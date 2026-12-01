(() => {
  const app = document.querySelector('.desk-app');
  const $ = (selector) => app.querySelector(selector);
  const t = JSON.parse(document.getElementById('demo-copy').textContent);
  const content = $('#desk-content');
  const atBottom = () => content.scrollHeight - content.scrollTop - content.clientHeight <= 2;
  const reducedMotion = matchMedia('(prefers-reduced-motion: reduce)');
  const words =
    Intl.Segmenter && new Intl.Segmenter(document.documentElement.lang, { granularity: 'word' });
  const model = $('#desk-model');
  const config = $('#desk-config');
  const catalog = {
    OpenAI: ['GPT-6.2 Sol', 'GPT-6.2 Astra'],
    Anthropic: ['Claude Sonnet 5.5', 'Claude Haiku 5.5', 'Claude Opus 5.5', 'Claude Fable 5.2'],
    DeepSeek: ['DeepSeek V4.1 Flash', 'DeepSeek V4 Pro'],
  };
  const destinations = {
    setup: 'engine',
    compose: 'chat',
    created: 'goal',
    incoming: 'goal',
    question: 'goal',
    schedule: 'schedule',
    memory: 'memory',
    ready: 'memory',
    running: 'goal',
    done: 'goal',
  };
  const owners = { A: 'maya', B: 'omar', C: 'sofia' };
  const timeline = t.weeks.flatMap(({ events, friday }, index) => [
    ...events,
    { day: friday, time: '16:00', reportWeek: index + 1 },
  ]);
  let phase, page, engine, editingFrom, decision, schedule, position, clock, timer;
  let visible = false;
  let readingReport = false;
  let finishReply;
  const followingGoal = () => page === 'goal' && !readingReport && atBottom();
  const stamp = (day, time) => t.sampleDate.replace('{d}', day) + '  ' + time;
  const created = () => schedule !== null;
  const awaitingDecision = () => !decision && timeline[position - 1]?.asks;
  const storyText = (value) => (typeof value === 'string' ? value : value[decision]);
  const selectedRuntime = () => config.elements.runtime.value;
  function element(tag, cls, text) {
    const node = document.createElement(tag);
    if (cls) node.className = cls;
    if (text) node.textContent = text;
    return node;
  }
  function streamReply(...paragraphs) {
    finishReply?.();
    if (page === 'chat')
      $('#desk-announcement').textContent = t.pet + ' — ' + paragraphs[0].textContent;
    if (!words || reducedMotion.matches || document.hidden || !visible) return;
    const lines = paragraphs.map((node) => {
      const text = node.textContent;
      const chunks = [];
      for (const { segment, isWordLike } of words.segment(text)) {
        if (isWordLike || !chunks.length) chunks.push(segment);
        else chunks[chunks.length - 1] += segment;
      }
      const partial = element('span', 'desk-writing');
      partial.setAttribute('aria-hidden', 'true');
      node.replaceChildren(element('span', 'sr', text), partial);
      return { node, text, chunks, partial };
    });
    let timeout;
    finishReply = () => {
      const follow = followingGoal();
      clearTimeout(timeout);
      for (const { node, text } of lines) node.textContent = text;
      finishReply = null;
      if (follow) bottom();
    };
    function writeChunk() {
      const follow = followingGoal();
      const line = lines[0];
      const chunk = line.chunks.shift();
      line.partial.append(chunk);
      if (!line.chunks.length) {
        line.node.textContent = line.text;
        lines.shift();
      }
      if (lines.length) timeout = setTimeout(writeChunk, /[.!?。！？]\s*$/.test(chunk) ? 105 : 46);
      else finishReply = null;
      if (follow) bottom();
    }
    writeChunk();
  }
  reducedMotion.addEventListener('change', () => finishReply?.());
  function loadModels(preferred) {
    model.replaceChildren();
    for (const [provider, names] of Object.entries(catalog)) {
      if (selectedRuntime() === 'Codex' && provider !== 'OpenAI') continue;
      const group = document.createElement('optgroup');
      group.label = provider;
      for (const name of names) group.append(new Option(name, name));
      model.append(group);
    }
    if ([...model.options].some((o) => o.value === preferred)) model.value = preferred;
  }
  function message(person, text, project) {
    const row = element('div', 'desk-message');
    row.dataset.author = person;
    const by = element('div', 'desk-by');
    if (person === 'pet') {
      const img = element('img');
      img.src = '/assets/xiaohai-avatar.webp';
      img.alt = '';
      by.append(img);
      by.title = engine.runtime + ' / ' + engine.model;
    }
    by.append(element('b', '', t[person]));
    if (project) by.append(element('span', 'desk-source', t['project' + project]));
    by.append(element('time', '', clock));
    const body = element('p', '', text);
    row.append(by, body);
    $('#desk-history').append(row);
    $('#desk-announcement').textContent = t[person] + ' — ' + text;
    return body;
  }
  function incoming(event) {
    const item = element('details', 'event-entry');
    const person = owners[event.project];
    const text = storyText(event.text);
    const head = element('summary');
    head.append(element('b', '', t['project' + event.project]), element('time', '', clock));
    item.append(head, element('p', '', t[person] + ' — ' + text));
    $('#desk-events').prepend(item);
    message(person, text, event.project);
  }
  function report(week, follow) {
    schedule.delivered = week;
    const { events, report: copy } = t.weeks[week - 1];
    const card = element('details', 'desk-report');
    card.id = 'weekly-report-' + week;
    const title = t.reportHeading.replace('{n}', week);
    const summary = element('summary');
    summary.append(element('b', '', title), element('time', '', clock));
    const lead = element('p', 'report-lead', copy.lead);
    const body = element('dl');
    for (const [project, person] of Object.entries(owners)) {
      const label = element('dt', '', t['project' + project]);
      label.append(element('small', '', t[person]));
      body.append(label, element('dd', '', storyText(copy[project])));
    }
    const sources = element('details', 'report-sources');
    sources.append(element('summary', '', t.sourceCount.replace('{n}', events.length)));
    const list = element('ul');
    for (const event of events) {
      const line = element('li');
      line.append(
        element('small', '', stamp(event.day, event.time) + '　' + t['project' + event.project]),
        element('p', '', storyText(event.text)),
      );
      list.append(line);
    }
    sources.append(list);
    card.append(summary, lead, body, sources);
    if (follow) {
      for (const previous of app.querySelectorAll('.desk-report')) previous.open = false;
    }
    card.open = follow;
    $('#desk-history').append(card);
    $('#desk-announcement').textContent = title + ' — ' + copy.lead;
    return [lead, ...body.querySelectorAll('dd')];
  }
  function refresh() {
    const delivered = schedule?.delivered ?? 0;
    const done = delivered === t.weeks.length;
    $('#desk-time').textContent = clock;
    const titles = {
      chat: t.chat,
      engine: engine ? t.runtime : t.chat,
      goal: created() ? t.goalName : t.goals,
      schedule: t.schedules,
      memory: t.memory,
      activity: t.activity,
    };
    $('#desk-title').textContent = titles[page];
    $('#desk-status').textContent =
      page === 'goal' && created()
        ? done
          ? t.complete
          : t.progressCount.replace('{n}', delivered)
        : engine
          ? engine.runtime + ' / ' + engine.model
          : '';
    for (const p of app.querySelectorAll('[data-panel]')) p.hidden = p.dataset.panel !== page;
    for (const b of app.querySelectorAll('.desk-sidebar [data-page]')) {
      if (b.dataset.page === (page === 'engine' && !engine ? 'chat' : page))
        b.setAttribute('aria-current', 'page');
      else b.removeAttribute('aria-current');
      b.toggleAttribute(
        'data-next',
        engine &&
          b.dataset.page === destinations[phase] &&
          page !== destinations[phase] &&
          phase !== 'done',
      );
    }
    $('#engine-label').textContent = engine ? engine.runtime : t.runtime;
    $('#goal-count').textContent = created() ? '1' : '';
    $('#chat-intro').hidden = created();
    $('#sent-goal').hidden = !created();
    const composing = page === 'chat' && phase === 'compose';
    $('#desk-compose').hidden = !composing;
    $('#desk-compose button').disabled = !composing;
    $('#goal-empty').hidden = created();
    $('#goal-detail').hidden = !created();
    $('#desk-choices').hidden = phase !== 'question';
    $('#see-schedule').hidden = phase !== 'schedule';
    $('#see-memory').hidden = phase !== 'memory';
    $('#follow-clock').hidden = phase !== 'ready';
    $('#event-empty').hidden = !!$('#desk-events').childElementCount;
    $('#schedule-empty').hidden = created();
    $('#schedule-detail').hidden = !created();
    if (schedule) {
      $('#receipt-first-run').textContent = stamp(t.weeks[0].friday, '16:00');
      $('#next-run').textContent = done ? t.allRuns : stamp(t.weeks[delivered].friday, '16:00');
    }
    app.querySelectorAll('.desk-checks button').forEach((b, i) => {
      b.disabled = i >= delivered;
      b.toggleAttribute('data-done', i < delivered);
    });
    const next = destinations[phase];
    $('#desk-return').hidden =
      page === next ||
      page === 'engine' ||
      (page === 'chat' && phase === 'created') ||
      (page === 'goal' && phase === 'schedule') ||
      (page === 'schedule' && phase === 'memory') ||
      phase === 'done';
  }
  function bottom() {
    if (page === 'goal') content.scrollTop = content.scrollHeight;
  }
  function queue() {
    if (
      timer ||
      !visible ||
      document.hidden ||
      !schedule ||
      awaitingDecision() ||
      position === timeline.length
    )
      return;
    // Leave the published report on screen longer than a single incoming update.
    const delay = timeline[position - 1]?.reportWeek ? 6000 : 1650;
    timer = setTimeout(() => {
      timer = null;
      const follow = followingGoal();
      const item = timeline[position++];
      clock = stamp(item.day, item.time);
      const reply = [];
      if (item.reportWeek) {
        reply.push(...report(item.reportWeek, follow || page !== 'goal'));
        if (position === timeline.length) {
          phase = 'done';
          reply.push(message('pet', t.finished));
        }
      } else {
        incoming(item);
        if (item.asks) {
          if (phase === 'incoming') phase = 'question';
          reply.push(message('pet', t.askDecision));
        }
      }
      refresh();
      if (follow && reply.length) streamReply(...reply);
      if (follow) bottom();
      queue();
    }, delay);
  }
  function visibilityChanged() {
    if (!visible || document.hidden) {
      finishReply?.();
      clearTimeout(timer);
      timer = null;
    } else queue();
  }
  function go(next, focus = true) {
    finishReply?.();
    if (!engine && next === 'chat') next = 'engine';
    if (next === 'engine' && engine) {
      if (page !== 'engine') editingFrom = page;
      config.elements.runtime.value = engine.runtime;
      loadModels(engine.model);
    }
    page = next;
    readingReport = false;
    const openingGoal = next === 'goal' && phase === 'created';
    if (openingGoal) phase = awaitingDecision() ? 'question' : 'incoming';
    else if (next === 'goal' && phase === 'ready')
      phase = position === timeline.length ? 'done' : 'running';
    else if (next === 'schedule' && phase === 'schedule') phase = 'memory';
    else if (next === 'memory' && phase === 'memory') phase = 'ready';
    refresh();
    if (focus) $('#desk-title').focus({ preventScroll: true });
    content.scrollTop = 0;
    if (openingGoal && position === 0) streamReply($('#desk-history .desk-message p'));
    if (next === 'goal') bottom();
    queue();
  }
  function reset(focus = false) {
    clearTimeout(timer);
    phase = 'setup';
    page = 'engine';
    engine = null;
    editingFrom = null;
    decision = null;
    schedule = null;
    timer = null;
    position = 0;
    clock = t.startTime;
    $('#desk-history').replaceChildren();
    $('#desk-events').replaceChildren();
    $('#desk-announcement').textContent = '';
    config.elements.runtime.value = 'Pi';
    loadModels('GPT-6.2 Sol');
    go('engine', focus);
  }
  config.addEventListener('change', (event) => {
    if (event.target.name === 'runtime') loadModels(model.value);
  });
  config.addEventListener('submit', (event) => {
    event.preventDefault();
    engine = { runtime: selectedRuntime(), model: model.value };
    const firstSetup = phase === 'setup';
    if (firstSetup) phase = 'compose';
    go(editingFrom || 'chat');
    if (firstSetup) streamReply($('#chat-intro'));
    editingFrom = null;
  });
  $('#desk-compose').addEventListener('submit', (event) => {
    event.preventDefault();
    if (phase !== 'compose') return;
    schedule = { delivered: 0 };
    phase = 'created';
    message('pet', t.watching);
    go('chat');
    streamReply($('#created-reply'));
    $('.goal-shortcut').focus({ preventScroll: true });
  });
  content.addEventListener('scroll', () => {
    if (atBottom()) readingReport = false;
  });
  if (app.closest('#main')) {
    content.addEventListener(
      'wheel',
      (event) => {
        if (
          !event.cancelable ||
          event.ctrlKey ||
          event.shiftKey ||
          event.deltaMode !== WheelEvent.DOM_DELTA_PIXEL ||
          Math.abs(event.deltaY) <= Math.abs(event.deltaX) ||
          content.scrollHeight <= content.clientHeight
        )
          return;
        // A fractional scroll limit can consume the first wheel tick after an automatic update.
        const leaving = event.deltaY > 0 ? atBottom() : content.scrollTop <= 1;
        if (leaving) {
          event.preventDefault();
          window.scrollBy({ top: event.deltaY, behavior: 'instant' });
        }
      },
      { passive: false },
    );
  }
  app.addEventListener('click', (event) => {
    const b = event.target.closest('button');
    const summary = event.target.closest('.desk-report summary');
    if (summary) {
      finishReply?.();
      readingReport = !summary.parentElement.open;
    }
    if (!b) return;
    if (b.dataset.page) {
      go(b.dataset.page);
      return;
    }
    if (b.dataset.decision && phase === 'question') {
      decision = b.dataset.decision;
      phase = 'schedule';
      streamReply(message('pet', t[decision === 'split' ? 'splitAck' : 'togetherAck']));
      refresh();
      bottom();
      $('#see-schedule').focus({ preventScroll: true });
      queue();
      return;
    }
    if (b.dataset.week) {
      finishReply?.();
      readingReport = true;
      const card = $('#weekly-report-' + b.dataset.week);
      card.open = true;
      content.scrollTop +=
        card.getBoundingClientRect().top - $('.desk-progress').getBoundingClientRect().bottom - 8;
      card.querySelector('summary').focus({ preventScroll: true });
    }
    if (b.id === 'resume-story') go(destinations[phase]);
    if (b.id === 'follow-clock') go('goal');
    if (b.id === 'desk-reset') reset(true);
  });
  reset();
  new IntersectionObserver(
    ([entry]) => {
      visible = entry.isIntersecting;
      visibilityChanged();
    },
    { threshold: 0 },
  ).observe(app);
  document.addEventListener('visibilitychange', visibilityChanged);
})();
