(function(){
/**
 * patches/fasttools_render/install.js - Native Antigravity collapsible command
 * dropdowns for fasttools `run_batch` MCP tool calls.
 *
 * Uses the host app's own L0 / M0 components and Tailwind tokens so every batch
 * command renders like native `run_command` with target, timeout, cwd, exit,
 * duration in the dropdown label, full input command inside, and formatted
 * output directly below.
 */
var global = typeof window !== 'undefined' ? window : this;

if (!global.__agFasttoolsRender) {
  var ANSI_RE = /\x1b\[[0-9;?]*[ -/]*[@-~]/g;
  var TEE_RE = /\[full\s+(\d+)\s*B\s+in\s+RAM:\s*(fasttools:\/\/tee\/\d+)[^\]]*\]/;
  var BATCH_HEAD_RE = /^\[(ok|fail)\s+(\d+)\/(\d+)(?:\s*[\u00b7·]\s*(\d+)ms)?\]\s*$/;
  var SINGLE_HEAD_RE = /^\[exit=(-?\d+)\s+(\d+)ms\]\s*$/;
  var CMD_H2_ERR_RE = /^## \[([^\]]+)\]\s*(.*?)\s*\(exit=(-?\d+)(?:\s+(\d+)ms)?(?:\s+cwd=([^)]*))?\)\s*$/;
  var CMD_H2_OK_RE = /^## \[([^\]]+)\]\s*(.*?)(?:\s+\((\d+)ms\))?\s*$/;
  var CMD_LINE_OK_RE = /^\[([^\]]+)\]\s+(.+?)(?:\s+\((\d+)ms\))?:\s?(.*)$/;

  function stripAnsi(s) {
    return typeof s === 'string' ? s.replace(ANSI_RE, '') : '';
  }

  function safeParseJson(raw) {
    if (!raw) return null;
    if (typeof raw === 'object') return raw;
    try {
      var first = JSON.parse(raw);
      return typeof first === 'string' ? JSON.parse(first) : first;
    } catch (e) {
      return null;
    }
  }

  function formatDuration(ms) {
    if (typeof ms !== 'number' || !isFinite(ms) || ms < 0) return '';
    if (ms < 1000) return Math.round(ms) + 'ms';
    if (ms < 60000) {
      if (ms < 10000) return (ms / 1000).toFixed(1).replace(/\.0$/, '') + 's';
      return Math.round(ms / 1000) + 's';
    }
    var m = Math.floor(ms / 60000);
    var s = Math.round((ms % 60000) / 1000);
    return m + 'm' + (s > 0 ? s + 's' : '');
  }

  function shortPath(p) {
    if (!p || typeof p !== 'string') return '';
    var parts = p.replace(/\/+$/, '').split('/').filter(Boolean);
    if (parts.length <= 2) return p;
    return '\u2026/' + parts.slice(-2).join('/');
  }

  function shortCmd(cmd) {
    if (!cmd || typeof cmd !== 'string') return '';
    var lines = cmd.split('\n');
    for (var i = 0; i < lines.length; i++) {
      var t = lines[i].trim();
      if (t) return t.length > 72 ? t.slice(0, 71) + '\u2026' : t;
    }
    return '';
  }

  function extractResultText(step) {
    var r = step && step.result;
    if (!r) return '';
    if (typeof r.value === 'string') return r.value;
    if (typeof r.resultString === 'string') return r.resultString;
    if (typeof r === 'string') return r;
    return '';
  }

  function parseInputCommands(args) {
    var batchTarget = (args && typeof args.target === 'string' && args.target.trim())
      ? args.target.trim()
      : 'local';
    var batchCwd = (args && typeof args.cwd === 'string' && args.cwd.trim())
      ? args.cwd.trim()
      : '';
    var batchTimeout = (args && typeof args.timeout_ms === 'number')
      ? args.timeout_ms
      : null;
    var batchPre = (args && typeof args.pre === 'string' && args.pre.trim())
      ? args.pre.trim()
      : '';
    var list = [];
    if (args && Array.isArray(args.jobs)) {
      for (var i = 0; i < args.jobs.length; i++) {
        var j = args.jobs[i] || {};
        list.push({
          id: j.id ? String(j.id) : String(i + 1),
          cmd: typeof j.cmd === 'string' ? j.cmd : '',
          target: batchTarget,
          cwd: (typeof j.cwd === 'string' && j.cwd.trim()) ? j.cwd.trim() : batchCwd,
          timeoutMs: typeof j.timeout_ms === 'number' ? j.timeout_ms : batchTimeout,
          pre: batchPre
        });
      }
    } else if (args && Array.isArray(args.cmds)) {
      for (var k = 0; k < args.cmds.length; k++) {
        list.push({
          id: String(k + 1),
          cmd: typeof args.cmds[k] === 'string' ? args.cmds[k] : '',
          target: batchTarget,
          cwd: batchCwd,
          timeoutMs: batchTimeout,
          pre: batchPre
        });
      }
    }
    return {
      target: batchTarget,
      cwd: batchCwd,
      timeoutMs: batchTimeout,
      pre: batchPre,
      digest: (args && typeof args.digest === 'string') ? args.digest : '',
      isAsync: Boolean(args && args.async),
      commands: list
    };
  }

  function parseOutput(rawText, inputs) {
    var clean = stripAnsi(rawText || '').replace(/\r\n/g, '\n');
    if (clean.indexOf('Error: ') === 0) {
      clean = clean.slice(7);
    }
    var teeNote = '';
    var teeMatch = clean.match(TEE_RE);
    if (teeMatch) {
      teeNote = teeMatch[0];
      clean = clean.replace(TEE_RE, '').replace(/\n+$/, '');
    }

    var trimmed = clean.trim();
    if (!trimmed) {
      return { header: '', items: [], teeNote: teeNote, asyncInfo: null, raw: '' };
    }
    if (trimmed.charAt(0) === '{') {
      var j = safeParseJson(trimmed);
      if (j && (j.job_id || j.state)) {
        return { header: j.state || 'async', items: [], teeNote: teeNote, asyncInfo: j, raw: trimmed };
      }
    }

    var lines = clean.split('\n');
    var startIdx = 0;
    var header = '';
    var overallOk = null;
    var mBatch = lines[0].match(BATCH_HEAD_RE);
    var mSingle = !mBatch ? lines[0].match(SINGLE_HEAD_RE) : null;
    if (mBatch) {
      overallOk = mBatch[1] === 'ok';
      header = mBatch[1] + ' ' + mBatch[2] + '/' + mBatch[3] + (mBatch[4] ? ' \u00b7 ' + formatDuration(Number(mBatch[4])) : '');
      startIdx = 1;
    } else if (mSingle) {
      var src = Number(mSingle[1]);
      overallOk = src === 0;
      header = 'exit=' + src + ' \u00b7 ' + formatDuration(Number(mSingle[2]));
      startIdx = 1;
    }

    var items = [];
    var cur = null;
    function flush() {
      if (cur) {
        cur.output = cur.lines.join('\n').replace(/^\n+|\n+$/g, '');
        delete cur.lines;
        items.push(cur);
        cur = null;
      }
    }

    for (var i = startIdx; i < lines.length; i++) {
      var line = lines[i];
      var mhErr = line.match(CMD_H2_ERR_RE);
      if (mhErr) {
        flush();
        cur = {
          id: mhErr[1],
          label: mhErr[2] || '',
          exitCode: Number(mhErr[3]),
          durationMs: mhErr[4] ? Number(mhErr[4]) : null,
          cwd: mhErr[5] || '',
          lines: []
        };
        continue;
      }
      var mhOk = line.match(CMD_H2_OK_RE);
      if (mhOk) {
        flush();
        cur = {
          id: mhOk[1],
          label: mhOk[2] || '',
          exitCode: 0,
          durationMs: mhOk[3] ? Number(mhOk[3]) : null,
          cwd: '',
          lines: []
        };
        continue;
      }
      if (!cur || items.length > 0 || cur.exitCode === 0) {
        var mlOk = line.match(CMD_LINE_OK_RE);
        if (mlOk && inputs.commands.some(function (c) { return c.id === mlOk[1]; })) {
          flush();
          items.push({
            id: mlOk[1],
            label: mlOk[2] || '',
            exitCode: 0,
            durationMs: mlOk[3] ? Number(mlOk[3]) : null,
            cwd: '',
            output: mlOk[4] || ''
          });
          continue;
        }
      }
      if (cur) {
        cur.lines.push(line);
      } else {
        cur = {
          id: inputs.commands[0] ? inputs.commands[0].id : '1',
          label: '',
          exitCode: overallOk === false ? 1 : (overallOk === true ? 0 : null),
          durationMs: null,
          cwd: '',
          lines: [line]
        };
      }
    }
    flush();

    return { header: header, overallOk: overallOk, items: items, teeNote: teeNote, asyncInfo: null, raw: clean };
  }

  function ChevronIcon(E, open) {
    return E.createElement('svg', {
      width: 14,
      height: 14,
      viewBox: '0 0 24 24',
      fill: 'none',
      stroke: 'currentColor',
      strokeWidth: 1.75,
      strokeLinecap: 'round',
      strokeLinejoin: 'round',
      className: 'shrink-0 text-muted-foreground transition-transform duration-150' + (open ? ' rotate-90' : '')
    }, E.createElement('path', { d: 'M9 6l6 6-6 6' }));
  }

  function CommandDropdown(props) {
    var E = props.React;
    var entry = props.entry;
    var isRunning = props.isRunning;
    var defaultOpen = props.defaultOpen;

    var openState = E.useState(Boolean(defaultOpen));
    var open = openState[0];
    var setOpen = openState[1];

    var copiedState = E.useState(false);
    var copied = copiedState[0];
    var setCopied = copiedState[1];

    E.useEffect(function () {
      if (entry.exitCode !== null && entry.exitCode !== 0) {
        setOpen(true);
      }
    }, [entry.exitCode]);

    var failed = entry.exitCode !== null && entry.exitCode !== 0;
    var succeeded = entry.exitCode === 0;
    var dotClass = 'h-1.5 w-1.5 rounded-full shrink-0 ' + (
      isRunning ? 'bg-amber-500 animate-pulse'
        : failed ? 'bg-red-500'
        : succeeded ? 'bg-emerald-500'
        : 'bg-muted-foreground'
    );

    var titleText = entry.cmd ? shortCmd(entry.cmd) : (entry.label || ('cmd ' + entry.id));
    var metaChips = [];
    if (entry.target) {
      metaChips.push(E.createElement('span', {
        key: 'target',
        className: 'px-1.5 py-0.5 rounded bg-secondary text-secondary-foreground border border-border/60'
      }, entry.target));
    }
    if (entry.timeoutMs !== null && entry.timeoutMs !== undefined) {
      metaChips.push(E.createElement('span', {
        key: 'timeout',
        className: 'px-1.5 py-0.5 rounded bg-muted/60 text-muted-foreground'
      }, 'timeout ' + formatDuration(entry.timeoutMs)));
    }
    if (entry.cwd) {
      metaChips.push(E.createElement('span', {
        key: 'cwd',
        className: 'hidden sm:inline text-muted-foreground truncate max-w-[140px]',
        title: entry.cwd
      }, shortPath(entry.cwd)));
    }
    if (failed) {
      metaChips.push(E.createElement('span', {
        key: 'exit',
        className: 'text-red-500 font-semibold'
      }, 'exit=' + entry.exitCode));
    }
    if (entry.durationMs !== null && entry.durationMs !== undefined) {
      metaChips.push(E.createElement('span', {
        key: 'dur',
        className: 'text-muted-foreground'
      }, formatDuration(entry.durationMs)));
    }

    function handleCopy(ev) {
      ev.stopPropagation();
      if (!entry.cmd || !navigator.clipboard || typeof navigator.clipboard.writeText !== 'function') return;
      navigator.clipboard.writeText(entry.cmd).then(function () {
        setCopied(true);
        setTimeout(function () { setCopied(false); }, 1200);
      }).catch(function () {});
    }

    var body = null;
    if (open) {
      var cmdBlock = E.createElement('div', {
        className: 'flex items-start gap-2 px-2.5 py-1.5 bg-muted/30'
      },
        E.createElement('span', {
          className: 'font-mono text-xs text-muted-foreground select-none shrink-0 mt-px'
        }, '$'),
        E.createElement('pre', {
          className: 'm-0 flex-1 min-w-0 font-mono text-xs text-foreground whitespace-pre-wrap break-all select-text'
        }, entry.cmd || entry.label || '(no command text)'),
        entry.cmd && E.createElement('button', {
          type: 'button',
          onClick: handleCopy,
          className: 'shrink-0 text-[10px] font-mono text-muted-foreground hover:text-foreground px-1.5 py-0.5 rounded border border-border/60 bg-background/70 cursor-pointer'
        }, copied ? 'Copied' : 'Copy')
      );

      var outContent = isRunning && !entry.output
        ? E.createElement('div', { className: 'font-mono text-xs text-muted-foreground' }, 'Running\u2026')
        : entry.output
          ? E.createElement('pre', {
              className: 'm-0 font-mono text-xs whitespace-pre-wrap break-words select-text max-h-80 overflow-auto ' + (failed ? 'text-red-400' : 'text-secondary-foreground')
            }, entry.output)
          : E.createElement('div', { className: 'font-mono text-xs text-muted-foreground italic' }, '(no output)');

      body = E.createElement('div', { className: 'border-t border-border' },
        cmdBlock,
        E.createElement('div', { className: 'border-t border-border px-2.5 py-2' }, outContent)
      );
    }

    return E.createElement('div', {
      className: 'flex flex-col overflow-hidden rounded-lg border border-border shadow-sm bg-background'
    },
      E.createElement('button', {
        type: 'button',
        'aria-expanded': open,
        onClick: function () { setOpen(function (v) { return !v; }); },
        className: 'w-full flex items-center gap-2 px-2.5 py-1.5 text-left bg-transparent border-0 cursor-pointer hover:bg-muted/40 transition-colors'
      },
        ChevronIcon(E, open),
        E.createElement('span', { className: dotClass }),
        E.createElement('span', {
          className: 'font-mono text-[11px] text-muted-foreground shrink-0'
        }, '[' + entry.id + ']'),
        E.createElement('span', {
          className: 'font-mono text-xs text-foreground truncate min-w-0 flex-1',
          title: entry.cmd || entry.label
        }, titleText),
        metaChips.length > 0 && E.createElement('div', {
          className: 'flex items-center gap-1.5 shrink-0 text-[10px] font-mono'
        }, metaChips)
      ),
      body
    );
  }

  function RunBatchStep(props) {
    var E = props.React;
    var L0 = props.L0;
    var M0 = props.M0;
    var step = props.step;
    var status = props.status;
    var loading = Boolean(props.loading);
    var progressMessage = props.progressMessage;

    var outerState = E.useState(true);
    var outerOpen = outerState[0];
    var setOuterOpen = outerState[1];

    var args = safeParseJson(step && step.toolCall && step.toolCall.argumentsJson) || {};
    var inputs = parseInputCommands(args);
    var rawOut = extractResultText(step);
    var parsed = parseOutput(rawOut, inputs);

    var entries = [];
    if (parsed.items.length > 0) {
      var byId = {};
      for (var i = 0; i < inputs.commands.length; i++) {
        byId[inputs.commands[i].id] = inputs.commands[i];
      }
      for (var j = 0; j < parsed.items.length; j++) {
        var it = parsed.items[j];
        var inp = byId[it.id] || inputs.commands[j] || {};
        entries.push({
          id: it.id || inp.id || String(j + 1),
          cmd: inp.cmd || '',
          label: it.label || '',
          target: inp.target || inputs.target,
          cwd: it.cwd || inp.cwd || '',
          timeoutMs: inp.timeoutMs !== undefined ? inp.timeoutMs : inputs.timeoutMs,
          exitCode: it.exitCode,
          durationMs: it.durationMs,
          output: it.output
        });
      }
    } else if (inputs.commands.length > 0) {
      for (var k = 0; k < inputs.commands.length; k++) {
        var c = inputs.commands[k];
        entries.push({
          id: c.id,
          cmd: c.cmd,
          label: '',
          target: c.target,
          cwd: c.cwd,
          timeoutMs: c.timeoutMs,
          exitCode: loading ? null : (parsed.overallOk === false ? 1 : (rawOut ? 0 : null)),
          durationMs: null,
          output: k === 0 ? (parsed.raw || '') : ''
        });
      }
    }

    var summaryParts = [];
    if (parsed.header) summaryParts.push(parsed.header);
    else if (loading) summaryParts.push('running');
    else if (inputs.commands.length > 0) summaryParts.push(inputs.commands.length + (inputs.commands.length === 1 ? ' cmd' : ' cmds'));
    if (inputs.target) summaryParts.push(inputs.target);
    if (inputs.timeoutMs !== null) summaryParts.push('timeout ' + formatDuration(inputs.timeoutMs));
    if (inputs.pre) summaryParts.push('pre:' + inputs.pre);
    var summary = summaryParts.join(' \u00b7 ');

    var titleEl = E.createElement(M0, {
      content: E.createElement(E.Fragment, null,
        'run_batch',
        E.createElement('span', { className: 'text-muted-foreground' },
          ' \u00b7 fasttools' + (summary ? ' \u00b7 ' + summary : '')
        )
      ),
      progressMessage: progressMessage
    });

    var bodyChildren = [];
    if (parsed.asyncInfo) {
      bodyChildren.push(E.createElement('div', {
        key: 'async',
        className: 'rounded-lg border border-border bg-background px-2.5 py-1.5 font-mono text-xs text-muted-foreground'
      }, 'async job ' + (parsed.asyncInfo.job_id || '') + (parsed.asyncInfo.state ? ' \u00b7 ' + parsed.asyncInfo.state : '')));
    }
    for (var m = 0; m < entries.length; m++) {
      var ent = entries[m];
      var defOpen = (ent.exitCode !== null && ent.exitCode !== 0) || (entries.length === 1 && loading);
      bodyChildren.push(E.createElement(CommandDropdown, {
        key: ent.id + ':' + m,
        React: E,
        entry: ent,
        isRunning: loading,
        defaultOpen: defOpen
      }));
    }
    if (parsed.teeNote) {
      bodyChildren.push(E.createElement('div', {
        key: 'tee',
        className: 'px-1 font-mono text-[11px] text-muted-foreground truncate',
        title: parsed.teeNote
      }, parsed.teeNote));
    }
    if (bodyChildren.length === 0 && rawOut) {
      bodyChildren.push(E.createElement('pre', {
        key: 'raw',
        className: 'm-0 rounded-lg border border-border bg-background px-2.5 py-2 font-mono text-xs text-secondary-foreground whitespace-pre-wrap break-words max-h-80 overflow-auto'
      }, stripAnsi(rawOut)));
    }

    var suppView = E.createElement('div', { className: 'flex flex-col gap-1.5 mt-0.5' }, bodyChildren);

    return E.createElement(L0, {
      testId: 'mcp-tool-step',
      loading: loading,
      status: status,
      isExpanded: outerOpen,
      onToggle: function () { setOuterOpen(function (v) { return !v; }); },
      title: titleEl,
      hasSupplementaryView: true,
      supplementaryView: suppView,
      indentExpandedContent: false
    });
  }

  global.__agFasttoolsRender = {
    RunBatchStep: RunBatchStep
  };
}


})();
