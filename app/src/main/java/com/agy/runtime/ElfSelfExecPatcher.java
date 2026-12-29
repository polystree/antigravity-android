package com.agy.runtime;

import android.util.Log;

import java.io.File;
import java.io.IOException;
import java.io.RandomAccessFile;
import java.nio.ByteBuffer;
import java.nio.ByteOrder;
import java.nio.charset.StandardCharsets;

/**
 * Patches {@code liblanguage_server.so} in place after manifest verification so
 * Linux/Android can {@code execve} the core directly instead of invoking
 * {@code libloader.so <core>}.
 *
 * <p>Direct execution makes {@code /proc/self/exe} resolve to
 * {@code liblanguage_server.so} rather than {@code libloader.so}, so generated
 * {@code plugin-cli} shims ({@code gh}, {@code gdocs}, {@code gdrive}, etc.)
 * invoke the core binary's {@code plugin-cli} subcommand instead of asking
 * glibc's dynamic linker to load a shared library named {@code plugin-cli}.
 *
 * <p>Only the ELF loader headers are updated ({@code PT_INTERP} -> app-private
 * {@code ld-linux-aarch64.so.1}, {@code DT_DEBUG} -> {@code DT_RPATH} pointing
 * to app-private {@code runtime/lib}); no Go code, relocations, or sections
 * are shifted. Fails closed (returns {@code false}) on any unexpected layout so
 * {@link RuntimeManager} falls back cleanly to {@code libloader.so}.
 */
public final class ElfSelfExecPatcher {

    private static final String TAG = "ElfSelfExecPatcher";

    private static final int ELFCLASS64 = 2;
    private static final int ELFDATA2LSB = 1;
    private static final int EM_AARCH64 = 183;

    private static final int PT_LOAD = 1;
    private static final int PT_DYNAMIC = 2;
    private static final int PT_INTERP = 3;

    private static final long DT_NULL = 0L;
    private static final long DT_STRTAB = 5L;
    private static final long DT_RPATH = 15L;
    private static final long DT_DEBUG = 21L;
    private static final long DT_RUNPATH = 29L;

    private ElfSelfExecPatcher() {
    }

    /** Returns true iff {@code core} already points {@code PT_INTERP} to {@code ldFile} and has {@code DT_RPATH} set to {@code libDir}. */
    public static boolean isPatchedFor(File core, File ldFile, File libDir) {
        if (core == null || ldFile == null || libDir == null || !core.isFile()) {
            return false;
        }
        String wantInterp = ldFile.getAbsolutePath();
        String wantRpath = libDir.getAbsolutePath();
        try (RandomAccessFile raf = new RandomAccessFile(core, "r")) {
            ElfLayout layout = parseLayout(raf);
            if (layout == null) {
                return false;
            }
            String curInterp = readCStringAtOffset(raf, layout.interpOffset, (int) layout.interpFileSz);
            if (!wantInterp.equals(curInterp)) {
                return false;
            }
            if (layout.rpathDynIndex < 0 || layout.strtabFileOff < 0) {
                return false;
            }
            long rpathOff = vaddrToOffset(layout, layout.strtabVaddr + layout.rpathVal);
            String curRpath = readCStringAtOffset(raf, rpathOff, 4096);
            return wantRpath.equals(curRpath);
        } catch (IOException e) {
            return false;
        }
    }

    /**
     * Patches {@code core} in place if needed. Safe and idempotent; returns
     * {@code true} when {@code core} is ready for direct {@code execve}.
     */
    public static boolean patchIfNeeded(File core, File ldFile, File libDir) {
        if (core == null || ldFile == null || libDir == null) {
            return false;
        }
        if (!core.isFile() || !ldFile.isFile() || !libDir.isDirectory()) {
            return false;
        }
        if (isPatchedFor(core, ldFile, libDir)) {
            return true;
        }

        byte[] interpBytes = (ldFile.getAbsolutePath() + "\0").getBytes(StandardCharsets.ISO_8859_1);
        byte[] rpathBytes = (libDir.getAbsolutePath() + "\0").getBytes(StandardCharsets.ISO_8859_1);
        if (interpBytes.length > 512 || rpathBytes.length > 512) {
            Log.w(TAG, "refusing to patch: interpreter or lib path unexpectedly long");
            return false;
        }

        try (RandomAccessFile raf = new RandomAccessFile(core, "rw")) {
            ElfLayout layout = parseLayout(raf);
            if (layout == null) {
                Log.w(TAG, "refusing to patch: unsupported ELF layout");
                return false;
            }
            if (layout.hasRunpath) {
                Log.w(TAG, "refusing to patch: DT_RUNPATH already present");
                return false;
            }
            int targetDynIndex = layout.rpathDynIndex >= 0 ? layout.rpathDynIndex : layout.debugDynIndex;
            if (targetDynIndex < 0 || layout.strtabFileOff < 0 || layout.strtabVaddr < 0) {
                Log.w(TAG, "refusing to patch: missing DT_STRTAB or reusable DT_DEBUG slot");
                return false;
            }
            if (layout.lastLoadOffset + layout.lastLoadFileSz != layout.fileSize) {
                Log.w(TAG, "refusing to patch: last PT_LOAD does not end at EOF");
                return false;
            }
            if (layout.lastLoadFileSz != layout.lastLoadMemSz) {
                Log.w(TAG, "refusing to patch: last PT_LOAD has BSS tail (filesz != memsz)");
                return false;
            }

            // Append strings 8-byte aligned right after the last PT_LOAD at EOF.
            long pad = (8L - (layout.fileSize & 7L)) & 7L;
            long interpOff = layout.fileSize + pad;
            long rpathOff = interpOff + interpBytes.length;
            long rpathPad = (8L - (rpathOff & 7L)) & 7L;
            rpathOff += rpathPad;
            long newEndOff = rpathOff + rpathBytes.length;
            long growth = newEndOff - layout.lastLoadOffset;
            long newLastLoadEndVa = layout.lastLoadVaddr + growth;

            if (overlapsAnyOtherLoad(layout, newLastLoadEndVa)) {
                Log.w(TAG, "refusing to patch: extended PT_LOAD would overlap another segment");
                return false;
            }

            long interpVaddr = layout.lastLoadVaddr + (interpOff - layout.lastLoadOffset);
            long interpPaddr = layout.lastLoadPaddr + (interpOff - layout.lastLoadOffset);
            long rpathVaddr = layout.lastLoadVaddr + (rpathOff - layout.lastLoadOffset);
            long rpathStrOffset = rpathVaddr - layout.strtabVaddr;
            if (rpathStrOffset < 0) {
                Log.w(TAG, "refusing to patch: negative DT_RPATH strtab offset");
                return false;
            }

            // 1. Write payload strings at EOF first (before flipping headers).
            if (pad > 0) {
                raf.seek(layout.fileSize);
                raf.write(new byte[(int) pad]);
            }
            raf.seek(interpOff);
            raf.write(interpBytes);
            if (rpathPad > 0) {
                raf.write(new byte[(int) rpathPad]);
            }
            raf.seek(rpathOff);
            raf.write(rpathBytes);

            // 2. Extend last PT_LOAD p_filesz and p_memsz.
            long lastPhOff = layout.phoff + (long) layout.lastLoadIndex * layout.phentsize;
            ByteBuffer szBuf = ByteBuffer.allocate(16).order(ByteOrder.LITTLE_ENDIAN);
            szBuf.putLong(growth);
            szBuf.putLong(growth);
            raf.seek(lastPhOff + 32L);
            raf.write(szBuf.array());

            // 3. Point PT_INTERP to appended interpreter path.
            long interpPhOff = layout.phoff + (long) layout.interpIndex * layout.phentsize;
            ByteBuffer interpPh = ByteBuffer.allocate(40).order(ByteOrder.LITTLE_ENDIAN);
            interpPh.putLong(interpOff);
            interpPh.putLong(interpVaddr);
            interpPh.putLong(interpPaddr);
            interpPh.putLong(interpBytes.length);
            interpPh.putLong(interpBytes.length);
            raf.seek(interpPhOff + 8L);
            raf.write(interpPh.array());

            // 4. Replace DT_DEBUG (or existing DT_RPATH) with DT_RPATH -> appended libDir.
            long dynEntryOff = layout.dynOffset + (long) targetDynIndex * 16L;
            ByteBuffer dynBuf = ByteBuffer.allocate(16).order(ByteOrder.LITTLE_ENDIAN);
            dynBuf.putLong(DT_RPATH);
            dynBuf.putLong(rpathStrOffset);
            raf.seek(dynEntryOff);
            raf.write(dynBuf.array());

            raf.getFD().sync();
            Log.i(TAG, "patched core for direct exec: interp=" + ldFile.getAbsolutePath()
                    + " rpath=" + libDir.getAbsolutePath());
            return true;
        } catch (Throwable t) {
            Log.w(TAG, "failed to patch core for direct exec: " + t.getMessage(), t);
            return false;
        }
    }

    private static boolean overlapsAnyOtherLoad(ElfLayout layout, long newLastEndVa) {
        for (int i = 0; i < layout.loadCount; i++) {
            if (layout.loadIndices[i] == layout.lastLoadIndex) {
                continue;
            }
            long start = layout.loadVaddrs[i];
            long end = start + layout.loadMemSzs[i];
            if (start < newLastEndVa && end > layout.lastLoadVaddr) {
                return true;
            }
        }
        return false;
    }

    private static String readCStringAtOffset(RandomAccessFile raf, long offset, int maxLen) throws IOException {
        if (offset < 0 || maxLen <= 0 || offset >= raf.length()) {
            return null;
        }
        int toRead = (int) Math.min(maxLen, raf.length() - offset);
        byte[] buf = new byte[toRead];
        raf.seek(offset);
        raf.readFully(buf);
        int end = 0;
        while (end < buf.length && buf[end] != 0) {
            end++;
        }
        return new String(buf, 0, end, StandardCharsets.ISO_8859_1);
    }

    private static long vaddrToOffset(ElfLayout layout, long vaddr) {
        for (int i = 0; i < layout.loadCount; i++) {
            long start = layout.loadVaddrs[i];
            long end = start + layout.loadFileSzs[i];
            if (vaddr >= start && vaddr < end) {
                return layout.loadOffsets[i] + (vaddr - start);
            }
        }
        return -1L;
    }

    private static ElfLayout parseLayout(RandomAccessFile raf) throws IOException {
        long fileSize = raf.length();
        if (fileSize < 64L) {
            return null;
        }
        byte[] ehBytes = new byte[64];
        raf.seek(0);
        raf.readFully(ehBytes);
        if (ehBytes[0] != 0x7f || ehBytes[1] != 'E' || ehBytes[2] != 'L' || ehBytes[3] != 'F') {
            return null;
        }
        if (ehBytes[4] != ELFCLASS64 || ehBytes[5] != ELFDATA2LSB) {
            return null;
        }
        ByteBuffer eh = ByteBuffer.wrap(ehBytes).order(ByteOrder.LITTLE_ENDIAN);
        int machine = eh.getShort(18) & 0xffff;
        if (machine != EM_AARCH64) {
            return null;
        }
        long phoff = eh.getLong(32);
        int phentsize = eh.getShort(54) & 0xffff;
        int phnum = eh.getShort(56) & 0xffff;
        if (phentsize < 56 || phnum <= 0 || phnum > 128 || phoff + (long) phentsize * phnum > fileSize) {
            return null;
        }

        ElfLayout layout = new ElfLayout();
        layout.fileSize = fileSize;
        layout.phoff = phoff;
        layout.phentsize = phentsize;
        layout.loadIndices = new int[phnum];
        layout.loadOffsets = new long[phnum];
        layout.loadVaddrs = new long[phnum];
        layout.loadFileSzs = new long[phnum];
        layout.loadMemSzs = new long[phnum];

        byte[] phBytes = new byte[56];
        ByteBuffer ph = ByteBuffer.wrap(phBytes).order(ByteOrder.LITTLE_ENDIAN);
        for (int i = 0; i < phnum; i++) {
            raf.seek(phoff + (long) i * phentsize);
            raf.readFully(phBytes);
            int pType = ph.getInt(0);
            long pOffset = ph.getLong(8);
            long pVaddr = ph.getLong(16);
            long pPaddr = ph.getLong(24);
            long pFileSz = ph.getLong(32);
            long pMemSz = ph.getLong(40);
            if (pType == PT_LOAD) {
                int idx = layout.loadCount++;
                layout.loadIndices[idx] = i;
                layout.loadOffsets[idx] = pOffset;
                layout.loadVaddrs[idx] = pVaddr;
                layout.loadFileSzs[idx] = pFileSz;
                layout.loadMemSzs[idx] = pMemSz;
                if (layout.lastLoadIndex < 0 || pOffset + pFileSz > layout.lastLoadOffset + layout.lastLoadFileSz) {
                    layout.lastLoadIndex = i;
                    layout.lastLoadOffset = pOffset;
                    layout.lastLoadVaddr = pVaddr;
                    layout.lastLoadPaddr = pPaddr;
                    layout.lastLoadFileSz = pFileSz;
                    layout.lastLoadMemSz = pMemSz;
                }
            } else if (pType == PT_INTERP) {
                layout.interpIndex = i;
                layout.interpOffset = pOffset;
                layout.interpFileSz = pFileSz;
            } else if (pType == PT_DYNAMIC) {
                layout.dynOffset = pOffset;
                layout.dynFileSz = pFileSz;
            }
        }
        if (layout.lastLoadIndex < 0 || layout.interpIndex < 0 || layout.dynOffset <= 0 || layout.dynFileSz < 16) {
            return null;
        }

        int dynCount = (int) (layout.dynFileSz / 16L);
        byte[] dynBytes = new byte[dynCount * 16];
        raf.seek(layout.dynOffset);
        raf.readFully(dynBytes);
        ByteBuffer dyn = ByteBuffer.wrap(dynBytes).order(ByteOrder.LITTLE_ENDIAN);
        for (int i = 0; i < dynCount; i++) {
            long tag = dyn.getLong(i * 16);
            long val = dyn.getLong(i * 16 + 8);
            if (tag == DT_NULL) {
                break;
            } else if (tag == DT_STRTAB) {
                layout.strtabVaddr = val;
            } else if (tag == DT_DEBUG) {
                layout.debugDynIndex = i;
            } else if (tag == DT_RPATH) {
                layout.rpathDynIndex = i;
                layout.rpathVal = val;
            } else if (tag == DT_RUNPATH) {
                layout.hasRunpath = true;
            }
        }
        if (layout.strtabVaddr >= 0) {
            layout.strtabFileOff = vaddrToOffset(layout, layout.strtabVaddr);
        }
        return layout;
    }

    private static final class ElfLayout {
        long fileSize;
        long phoff;
        int phentsize;

        int loadCount;
        int[] loadIndices;
        long[] loadOffsets;
        long[] loadVaddrs;
        long[] loadFileSzs;
        long[] loadMemSzs;

        int lastLoadIndex = -1;
        long lastLoadOffset;
        long lastLoadVaddr;
        long lastLoadPaddr;
        long lastLoadFileSz;
        long lastLoadMemSz;

        int interpIndex = -1;
        long interpOffset;
        long interpFileSz;

        long dynOffset;
        long dynFileSz;

        long strtabVaddr = -1L;
        long strtabFileOff = -1L;
        int debugDynIndex = -1;
        int rpathDynIndex = -1;
        long rpathVal;
        boolean hasRunpath;
    }
}
