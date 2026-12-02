// Sidebar filtering and navigation for Codex session transcript viewer.

let activeFilter = 'default';

function setFilter(filter, btn) {
  activeFilter = filter;
  document.querySelectorAll('.filter-btn').forEach(b => b.classList.remove('active'));
  btn.classList.add('active');
  applyFilters();
}

function filterTree(search) {
  applyFilters(search);
}

function nodeMatchesFilter(node) {
  const classes = node.className;

  if (activeFilter === 'no-tools') {
    return !classes.includes('tree-role-tool') && !classes.includes('tree-role-system');
  }
  if (activeFilter === 'user-only') {
    return classes.includes('tree-role-user');
  }
  if (activeFilter === 'answers') {
    return classes.includes('tree-role-answer');
  }
  if (activeFilter === 'default') {
    return !classes.includes('tree-role-system') && !classes.includes('tree-role-thinking');
  }
  return true;
}

function applyFilters(search) {
  search = (search || document.getElementById('tree-search').value).toLowerCase();

  document.querySelectorAll('.tree-node').forEach(node => {
    const text = node.textContent.toLowerCase();
    let visible = nodeMatchesFilter(node);
    if (visible && search) {
      visible = text.includes(search);
    }
    node.style.display = visible ? '' : 'none';
  });

  document.querySelectorAll('.agent-group').forEach(group => {
    const nodes = group.querySelectorAll('.tree-node');
    const header = group.querySelector('.agent-group-header');
    const headerText = header ? header.textContent.toLowerCase() : '';
    const anyChildVisible = Array.from(nodes).some(n => n.style.display !== 'none');
    const headerMatchesSearch = !search || headerText.includes(search);
    group.style.display = (anyChildVisible || headerMatchesSearch) ? '' : 'none';
  });
}

function toggleAgentGroup(event, header) {
  event.preventDefault();
  const group = header.closest('.agent-group');
  if (!group) return;
  group.classList.toggle('open');
  const id = header.getAttribute('href')?.slice(1);
  if (id) {
    const el = document.getElementById(id);
    if (el) {
      el.scrollIntoView({ behavior: 'smooth', block: 'start' });
      el.style.outline = '2px solid var(--accent)';
      setTimeout(() => { el.style.outline = ''; }, 2000);
    }
  }
  document.querySelectorAll('.tree-node').forEach(n => n.classList.remove('active'));
  header.classList.add('active');
}

document.querySelectorAll('[data-toggle-agent]').forEach(header => {
  header.addEventListener('click', function(e) {
    toggleAgentGroup(e, this);
  });
});

document.querySelectorAll('.tree-node').forEach(node => {
  node.addEventListener('click', function(e) {
    e.preventDefault();
    const id = this.getAttribute('href')?.slice(1);
    if (id) {
      const el = document.getElementById(id);
      if (el) {
        el.scrollIntoView({ behavior: 'smooth', block: 'center' });
        el.style.outline = '2px solid var(--accent)';
        setTimeout(() => { el.style.outline = ''; }, 2000);
      }
    }
    document.querySelectorAll('.tree-node, .agent-group-header').forEach(n => n.classList.remove('active'));
    this.classList.add('active');
  });
});

applyFilters();

// ---------------------------------------------------------------------------
// Session analysis modal + gantt timeline
// ---------------------------------------------------------------------------

function formatDurationMs(ms) {
  if (ms == null || ms < 0) return '—';
  if (ms < 1000) return ms + 'ms';
  const sec = ms / 1000;
  if (sec < 60) return sec.toFixed(1) + 's';
  const minutes = Math.floor(sec / 60);
  const secs = Math.round(sec % 60);
  if (minutes < 60) return minutes + 'm ' + secs + 's';
  const hours = Math.floor(minutes / 60);
  const mins = minutes % 60;
  return hours + 'h ' + mins + 'm';
}

function formatTokens(tokens) {
  if (!tokens) return '—';
  const inn = (tokens.in || 0).toLocaleString();
  const out = (tokens.out || 0).toLocaleString();
  const reasoning = (tokens.reasoning || 0).toLocaleString();
  return 'in:' + inn + ' out:' + out + ' reasoning:' + reasoning;
}

function tokenVolume(tokens) {
  if (!tokens) return 0;
  return (tokens.in || 0) + (tokens.out || 0) + (tokens.reasoning || 0);
}

function depthColor(depth) {
  const hues = [160, 200, 260, 310, 30, 55];
  const h = hues[depth % hues.length];
  return 'hsla(' + h + ', 45%, 45%, 0.85)';
}

function pctPos(ms, start, span) {
  if (span <= 0 || ms == null) return 0;
  return Math.max(0, Math.min(100, ((ms - start) / span) * 100));
}

function pctWidth(ms, span) {
  if (span <= 0 || !ms) return 0.4;
  return Math.max(0.4, Math.min(100, (ms / span) * 100));
}

function initAnalysisModal() {
  const dataEl = document.getElementById('analysis-data');
  const openBtn = document.getElementById('open-analysis');
  const modal = document.getElementById('analysis-modal');
  if (!dataEl || !openBtn || !modal) return;

  let data;
  try {
    data = JSON.parse(dataEl.textContent || '{}');
  } catch (_e) {
    return;
  }

  const backdrop = document.getElementById('analysis-backdrop');
  const closeBtn = document.getElementById('close-analysis');
  const summaryEl = document.getElementById('analysis-summary');
  const axisEl = document.getElementById('analysis-axis');
  const ganttEl = document.getElementById('analysis-gantt');
  const detailEl = document.getElementById('analysis-detail');
  const tooltip = document.getElementById('analysis-tooltip');
  const span = data.timeline_span_ms || 1;
  const start = data.timeline_start_ms || 0;

  const rowById = {};
  (data.rows || []).forEach(function(row) { rowById[row.session_id] = row; });

  const maxTokens = Math.max(
    1,
    ...(data.rows || []).map(function(r) { return tokenVolume(r.tokens); })
  );

  function openModal() {
    modal.hidden = false;
    document.body.style.overflow = 'hidden';
    renderSummary();
    renderAxis();
    renderGantt();
  }

  function closeModal() {
    modal.hidden = true;
    document.body.style.overflow = '';
    if (tooltip) tooltip.hidden = true;
  }

  openBtn.addEventListener('click', openModal);
  closeBtn.addEventListener('click', closeModal);
  backdrop.addEventListener('click', closeModal);
  document.addEventListener('keydown', function(e) {
    if (e.key === 'Escape' && !modal.hidden) closeModal();
  });

  function renderSummary() {
    summaryEl.innerHTML =
      summaryItem('Wall time', data.wall_duration_label || formatDurationMs(data.wall_duration_ms)) +
      summaryItem('Tool calls', String(data.total_tool_calls || 0)) +
      summaryItem('Agents', (data.loaded_sessions || 0) + '/' + (data.total_sessions || 0)) +
      summaryItem('Root tokens', formatTokens(data.root_tokens || data.root && data.root.tokens));
  }

  function summaryItem(label, value) {
    return '<div class="analysis-summary-item"><span class="analysis-summary-label">' +
      label + '</span><span class="analysis-summary-value">' + value + '</span></div>';
  }

  function renderAxis() {
    const ticks = 5;
    let ticksHtml = '';
    for (let i = 0; i <= ticks; i++) {
      const pct = (i / ticks) * 100;
      const ms = start + (span * i) / ticks;
      const label = formatDurationMs(ms - start);
      ticksHtml += '<span class="analysis-axis-tick" style="left:' + pct + '%">' + label + '</span>';
    }
    axisEl.innerHTML = '<div></div><div class="analysis-axis-track">' + ticksHtml + '</div>';
  }

  function barHeight(tokenTotal) {
    const minH = 14;
    const maxH = 44;
    if (!tokenTotal) return minH;
    const ratio = tokenTotal / maxTokens;
    return Math.round(minH + ratio * (maxH - minH));
  }

  function showTooltip(html, x, y) {
    if (!tooltip) return;
    tooltip.innerHTML = html;
    tooltip.hidden = false;
    tooltip.style.left = Math.min(x + 12, window.innerWidth - 340) + 'px';
    tooltip.style.top = Math.min(y + 12, window.innerHeight - 120) + 'px';
  }

  function hideTooltip() {
    if (tooltip) tooltip.hidden = true;
  }

  function selectRow(row) {
    ganttEl.querySelectorAll('.gantt-bar, .gantt-label').forEach(function(el) {
      el.classList.remove('selected');
    });
    const bar = ganttEl.querySelector('.gantt-bar[data-session-id="' + row.session_id + '"]');
    const label = ganttEl.querySelector('.gantt-label[data-session-id="' + row.session_id + '"]');
    if (bar) bar.classList.add('selected');
    if (label) label.classList.add('selected');
    renderDetail(row);
  }

  function renderDetail(row) {
    const tb = row.time_breakdown || {};
    const anchor = row.anchor_id && row.depth > 0
      ? '<a href="#' + row.anchor_id + '" class="analysis-view-transcript">view transcript →</a>'
      : '';

    function summaryRow(label, ms, pct, color) {
      const width = pct || 0;
      return '<div class="time-summary-row">' +
        '<span class="time-summary-label">' + label + '</span>' +
        '<div class="time-summary-track"><div class="time-summary-fill" style="width:' +
        width + '%;background:' + (color || '#808080') + '"></div></div>' +
        '<span class="time-summary-dur">' + formatDurationMs(ms) +
        (pct != null ? ' <span class="time-summary-pct">(' + pct + '%)</span>' : '') +
        '</span></div>';
    }

    function aggTable(title, rows, hint) {
      if (!rows || !rows.length) return '';
      const body = rows.map(function(item) {
        const active = item.active_ms != null && item.active_ms !== item.duration_ms
          ? ' <span class="time-summary-pct">active ' + formatDurationMs(item.active_ms) + '</span>'
          : '';
        return '<tr><td><span class="agg-dot" style="background:' + (item.color || '#808080') +
          '"></span>' + escapeHtml(item.name) +
          ' <span class="agg-count">×' + item.count + '</span></td>' +
          '<td class="dur">' + formatDurationMs(item.duration_ms) +
          ' <span class="time-summary-pct">(' + (item.pct || 0) + '% work)</span>' +
          active + '</td></tr>';
      }).join('');
      const hintHtml = hint ? '<div class="time-agg-hint">' + hint + '</div>' : '';
      return '<div class="time-agg-section"><div class="time-agg-title">' + title +
        '</div>' + hintHtml +
        '<table class="analysis-tool-table"><tbody>' + body + '</tbody></table></div>';
    }

    const workHint = 'Work time sums call durations (parallel calls overlap). ' +
      'Active time is wall-clock coverage on the timeline.';

    const timeSection =
      '<div class="time-breakdown">' +
      '<div class="time-agg-title">Time breakdown</div>' +
      summaryRow('Wall clock', tb.wall_ms, 100, '#666') +
      summaryRow('LLM / idle', tb.llm_ms, tb.llm_pct, '#5f87ff') +
      summaryRow('Tool active', tb.tool_union_ms, tb.tool_union_pct, '#10a37f') +
      summaryRow('Tool work', tb.tool_work_ms, tb.tool_work_pct, '#0d8c6d') +
      '</div>';

    detailEl.innerHTML =
      '<div class="analysis-detail-header">' +
      '<div><div class="analysis-detail-title">' + escapeHtml(row.display_name) + '</div>' +
      '<div class="analysis-detail-meta">' +
      formatTokens(row.tokens) +
      (row.missing ? ' · <span style="color:var(--error)">missing</span>' : '') +
      '</div></div>' +
      '<div class="analysis-detail-actions">' + anchor + '</div></div>' +
      timeSection +
      aggTable('Tools by name (work time)', tb.by_tool, workHint);

    const viewLink = detailEl.querySelector('.analysis-view-transcript');
    if (viewLink) {
      viewLink.addEventListener('click', function(e) {
        e.preventDefault();
        closeModal();
        const target = document.getElementById(row.anchor_id);
        if (target) {
          target.scrollIntoView({ behavior: 'smooth', block: 'start' });
          target.style.outline = '2px solid var(--accent)';
          setTimeout(function() { target.style.outline = ''; }, 2000);
        }
      });
    }
  }

  function escapeHtml(text) {
    const d = document.createElement('div');
    d.textContent = text || '';
    return d.innerHTML;
  }

  function renderGantt() {
    ganttEl.innerHTML = '';
    (data.rows || []).forEach(function(row) {
      const rowEl = document.createElement('div');
      rowEl.className = 'gantt-row';

      const indent = 'padding-left:' + (8 + row.depth * 14) + 'px';
      const label = document.createElement('div');
      label.className = 'gantt-label' + (row.missing ? ' missing' : '');
      label.style.cssText = indent;
      label.title = row.display_name;
      const prefix = row.depth > 0 ? '└ ' : '';
      label.textContent = prefix + row.display_name;
      label.dataset.sessionId = row.session_id;
      label.addEventListener('click', function() { selectRow(row); });

      const track = document.createElement('div');
      track.className = 'gantt-track';
      const h = barHeight(tokenVolume(row.tokens));
      track.style.setProperty('--bar-height', h + 'px');

      const left = pctPos(row.start_ms, start, span);
      const width = pctWidth(row.wall_duration_ms, span);
      const bar = document.createElement('div');
      bar.className = 'gantt-bar';
      bar.dataset.sessionId = row.session_id;
      bar.style.left = left + '%';
      bar.style.width = width + '%';
      bar.style.height = h + 'px';
      bar.style.background = depthColor(row.depth);

      bar.addEventListener('mouseenter', function(e) {
        showTooltip(
          '<strong>' + escapeHtml(row.display_name) + '</strong><br>' +
          'Wall: ' + formatDurationMs(row.wall_duration_ms) + '<br>' +
          'Tools: ' + row.tool_call_count + ' (' + formatDurationMs(row.tool_duration_ms) + ')<br>' +
          'Tokens: ' + formatTokens(row.tokens),
          e.clientX, e.clientY
        );
      });
      bar.addEventListener('mousemove', function(e) {
        showTooltip(
          '<strong>' + escapeHtml(row.display_name) + '</strong><br>' +
          'Wall: ' + formatDurationMs(row.wall_duration_ms) + '<br>' +
          'Tools: ' + row.tool_call_count + ' (' + formatDurationMs(row.tool_duration_ms) + ')<br>' +
          'Tokens: ' + formatTokens(row.tokens),
          e.clientX, e.clientY
        );
      });
      bar.addEventListener('mouseleave', hideTooltip);
      bar.addEventListener('click', function() { selectRow(row); });

      const barStartMs = row.start_ms || start;
      const barSpanMs = Math.max(row.wall_duration_ms || 1, 1);

      function pctWithinBar(ms) {
        if (ms == null) return 0;
        return Math.max(0, Math.min(100, ((ms - barStartMs) / barSpanMs) * 100));
      }

      (row.tool_calls || []).forEach(function(call) {
        if (!call.start_ms) return;
        const callStart = call.start_ms;
        const callEnd = call.end_ms || (call.start_ms + (call.duration_ms || 0));
        const leftInBar = pctWithinBar(callStart);
        const widthInBar = Math.max(
          1,
          Math.min(100 - leftInBar, ((callEnd - callStart) / barSpanMs) * 100)
        );
        if (widthInBar <= 0) return;
        const tool = document.createElement('div');
        tool.className = 'gantt-tool';
        tool.style.left = leftInBar + '%';
        tool.style.width = widthInBar + '%';
        tool.style.background = call.color || '#808080';
        tool.title = call.name + ' · ' + formatDurationMs(call.duration_ms);
        bar.appendChild(tool);
      });

      track.appendChild(bar);
      rowEl.appendChild(label);
      rowEl.appendChild(track);
      ganttEl.appendChild(rowEl);
    });
  }
}

initAnalysisModal();
