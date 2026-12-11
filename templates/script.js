lucide.createIcons();

// Roles from the SRS: 1 Admin, 2 Executive, 3 Normal User. The server enforces them; this only shapes the page.
const ROLE = Number(document.body.dataset.role);
const IS_ADMIN = ROLE === 1;
const IS_EXEC = ROLE === 2;

// GSAP comes from a CDN. Without it (or with reduced motion) everything still works, just without motion.
const hasGsap = typeof window.gsap !== 'undefined';
const reduceMotion = window.matchMedia('(prefers-reduced-motion: reduce)').matches;
const animate = hasGsap && !reduceMotion;
if (hasGsap) gsap.defaults({ ease: 'expo.out', duration: 0.5 });

// ---------------------------------------------------------------------------
// State
// ---------------------------------------------------------------------------
let currentView = 'dashboard';
let selectedFile = null;
let job = null;            // { fileName } while an analysis is running
let currentReport = null;  // report shown on the Meeting Report page
let latestReportId = null; // newest finished report, for the "View report" toast

const pageTitles = {
    dashboard: 'Dashboard',
    analyze: 'New Analysis',
    loading: 'New Analysis',
    results: 'Meeting Report',
    history: 'History',
    graph: 'People',
    admin: 'Admin',
    settings: 'Settings'
};

const mainEl = document.getElementById('main');
const toolbar = document.getElementById('toolbar');

// ---------------------------------------------------------------------------
// Saved reports live in the server database (per user). This is an in-memory copy for fast rendering.
// ---------------------------------------------------------------------------
let reportCache = [];

function loadReports() {
    return reportCache;
}

async function refreshReports() {
    if (IS_ADMIN) return; // admins never load meetings
    try {
        const res = await fetch('/api/reports');
        if (res.status === 401) { location.href = '/login'; return; }
        if (res.ok) reportCache = await res.json();
    } catch { /* offline: keep what we have */ }
    renderDashboard();
    if (currentView === 'history') renderHistory();
}

// The server already saved the meeting during /analyze; this just adds it to the local list.
function addReport(report, saved) {
    reportCache = [report, ...reportCache];
    if (!saved) showToast('This report could not be saved to your history.', true);
}

// The list holds metadata only; a meeting's transcript is fetched when it is opened.
async function getReport(id) {
    const cached = reportCache.find(r => r.id === id) || (currentReport && currentReport.id === id ? currentReport : null);
    if (cached && cached.lines) return cached;
    try {
        const res = await fetch(`/api/reports/${encodeURIComponent(id)}`);
        if (res.ok) {
            const full = await res.json();
            reportCache = reportCache.map(r => r.id === id ? full : r);
            return full;
        }
    } catch { /* fall through */ }
    return null;
}

async function clearHistory() {
    if (!confirm('Delete all of your own saved reports? This cannot be undone.')) return;
    try {
        const res = await fetch('/api/reports', { method: 'DELETE' });
        if (!res.ok) throw new Error();
    } catch { showToast('Could not clear history.', true); return; }
    reportCache = reportCache.filter(r => !r.mine);
    renderHistory();
    renderDashboard();
    showToast('History cleared');
}

async function deleteReportRow(r) {
    if (!confirm(`Delete "${r.title || r.fileName}"? This cannot be undone.`)) return;
    try { await api('DELETE', `/api/reports/${encodeURIComponent(r.id)}`); }
    catch (error) { showToast(error.message, true); return; }
    reportCache = reportCache.filter(x => x.id !== r.id);
    renderHistory();
    renderDashboard();
    showToast('Meeting deleted');
}

// ---------------------------------------------------------------------------
// Views
// ---------------------------------------------------------------------------
function moveNavIndicator(btn, instant = false) {
    const indicator = document.getElementById('nav-indicator');
    if (!btn) { indicator.style.opacity = '0'; return; }
    const y = btn.offsetTop; // indicator and buttons share #side-nav as offset parent
    indicator.style.opacity = '1';
    if (animate && !instant) gsap.to(indicator, { y, duration: 0.5, ease: 'expo.out', overwrite: 'auto' });
    else if (hasGsap) gsap.set(indicator, { y });
    else indicator.style.transform = `translateY(${y}px)`;
}

function switchView(viewId) {
    // "New Analysis" shows the progress screen while a job is running, instead of a fresh upload form.
    if (viewId === 'analyze' && job) viewId = 'loading';
    if (viewId === 'dashboard') renderDashboard();
    if (viewId === 'history') renderHistory();
    if (viewId === 'admin') renderAdmin();
    if (viewId === 'graph') renderGraph();
    if (viewId === 'analyze') loadSpeakerDirectory();

    const changed = viewId !== currentView;
    currentView = viewId;
    if (viewId !== 'results') { stopAudio(); hideBubble(); }
    if (typeof syncChatScope === 'function') syncChatScope();

    document.querySelectorAll('.view-section').forEach(el => el.classList.remove('active'));
    const target = document.getElementById(`view-${viewId}`);
    target.classList.add('active');
    document.getElementById('page-title').textContent = pageTitles[viewId] || 'Majlis';

    // Analyze, progress and new reports all live under "New Analysis"; opened past reports under History.
    const navId = { loading: 'analyze', results: currentReport && currentReport.fromHistory ? 'history' : 'analyze' }[viewId] || viewId;
    document.querySelectorAll('.nav-btn').forEach(btn => btn.classList.remove('is-active'));
    const activeBtn = document.getElementById(`nav-${navId}`);
    activeBtn.classList.add('is-active');
    moveNavIndicator(activeBtn);
    if (navId === 'analyze') setNavNews(false);

    if (changed) mainEl.scrollTop = 0;
    toolbar.classList.toggle('is-scrolled', false);
    updateWaves();

    if (animate && changed) {
        gsap.fromTo(target.querySelectorAll(':scope > *, .loading-wrap > *'),
            { autoAlpha: 0, y: 6 },
            { autoAlpha: 1, y: 0, duration: 0.22, stagger: 0.02, ease: 'power2.out', overwrite: true, clearProps: 'transform,visibility' });
    }
}

// Toolbar gets a frosted bar and the small title once the large title scrolls away.
mainEl.addEventListener('scroll', () => {
    toolbar.classList.toggle('is-scrolled', mainEl.scrollTop > 36);
}, { passive: true });

window.addEventListener('resize', () => moveNavIndicator(document.querySelector('.nav-btn.is-active'), true));

// Sidebar status next to "New Analysis": spinner while running, dot when a report is waiting.
function setNavBusy(busy) {
    const btn = document.getElementById('nav-analyze');
    const status = document.getElementById('nav-analyze-status');
    btn.classList.toggle('is-busy', busy);
    if (busy) {
        btn.classList.remove('has-news');
        status.innerHTML = '<i data-lucide="loader-circle" class="spin"></i>Working';
        lucide.createIcons();
    }
}
function setNavNews(news) {
    const btn = document.getElementById('nav-analyze');
    btn.classList.toggle('has-news', news);
    if (news) document.getElementById('nav-analyze-status').innerHTML = '<span class="nav-dot"></span>Ready';
}

// ---------------------------------------------------------------------------
// Dashboard and History lists
// ---------------------------------------------------------------------------
function formatDuration(secs) {
    if (!secs) return '';
    const m = Math.round(secs / 60);
    return m < 1 ? `${Math.round(secs)} sec` : m < 60 ? `${m} min` : `${Math.floor(m / 60)} h ${m % 60} min`;
}

function formatDate(ts) {
    return new Date(ts).toLocaleString(undefined, { dateStyle: 'medium', timeStyle: 'short' });
}

function reportMeta(r) {
    const parts = [formatDate(r.createdAt)];
    if (r.duration) parts.push(formatDuration(r.duration));
    if (r.speakers) parts.push(`${r.speakers} speaker${r.speakers === 1 ? '' : 's'}`);
    return parts.join(', ');
}

function meetingRow(r, deletable) {
    const wrap = document.createElement('div');
    wrap.className = 'meeting-wrap';
    const row = document.createElement('button');
    row.className = 'meeting';
    row.onclick = () => openReport(r.id, true);
    row.innerHTML = `
        <span class="meeting-main">
            <span class="meeting-name" style="display:block"></span>
            <span class="meeting-meta num" style="display:block"></span>
        </span>
        <i data-lucide="chevron-right"></i>`;
    row.querySelector('.meeting-name').textContent = r.title || r.fileName;
    const meta = row.querySelector('.meeting-meta');
    meta.textContent = reportMeta(r);
    if (r.canReview && r.hasUnpublishedInsights) meta.append(' · Ready for review');
    if (r.mine === false) {
        const who = document.createElement('span');
        who.className = 'meeting-owner';
        who.textContent = `${r.owner}: `;
        meta.prepend(who);
    }
    wrap.appendChild(row);
    if (deletable && r.mine !== false) {
        const del = document.createElement('button');
        del.type = 'button';
        del.className = 'icon-btn btn-danger';
        del.setAttribute('aria-label', `Delete ${r.title || r.fileName}`);
        del.innerHTML = '<i data-lucide="trash-2"></i>';
        del.onclick = () => deleteReportRow(r);
        wrap.appendChild(del);
    } else if (deletable) {
        // Keep the chevrons of read-only team rows aligned with rows that have a delete button.
        wrap.appendChild(el('span', 'icon-btn-spacer'));
    }
    return wrap;
}

function formatTotalTime(seconds) {
    if (seconds < 60) return `${Math.round(seconds)} sec`;
    return seconds < 3600 ? `${Math.round(seconds / 60)} min` : `${(seconds / 3600).toFixed(1)}h`;
}

function emptyState(icon, title, text, withButton) {
    const el = document.createElement('div');
    el.className = 'empty';
    el.innerHTML = `<div class="empty-icon"><i data-lucide="${icon}"></i></div><h3></h3><p></p>`;
    el.querySelector('h3').textContent = title;
    el.querySelector('p').textContent = text;
    if (withButton) {
        const b = document.createElement('button');
        b.className = 'btn btn-primary';
        b.textContent = 'Analyze a recording';
        b.onclick = () => switchView('analyze');
        el.appendChild(b);
    }
    return el;
}

function renderDashboard() {
    const reports = loadReports();
    const seconds = reports.reduce((sum, r) => sum + (r.duration || 0), 0);
    document.getElementById('stat-meetings').textContent = reports.length;
    document.getElementById('dashboard-sub').textContent = reports.length
        ? `${reports.length} meeting${reports.length === 1 ? '' : 's'} analyzed, ${formatTotalTime(seconds)} of audio`
        : 'Upload a recording to get a transcript, summary and action items';
    document.getElementById('stat-hours').textContent = formatTotalTime(seconds);
    // Distinct people, not speaker slots: the same colleague in five meetings counts once.
    document.getElementById('stat-speakers').textContent =
        new Set(reports.flatMap(r => (r.speakerNames || []).map(n => n.trim().toLowerCase()))).size;

    const list = document.getElementById('recent-list');
    list.replaceChildren();
    if (reports.length) reports.slice(0, 3).forEach(r => list.appendChild(meetingRow(r)));
    else list.appendChild(emptyState('mic', 'No meetings analyzed yet', 'Upload an audio recording of your first meeting to extract speakers, transcripts, and AI-generated executive summaries.', true));
    document.getElementById('see-all').hidden = reports.length <= 3;
    lucide.createIcons();
}

function renderHistory() {
    const all = loadReports();
    const query = (document.getElementById('history-search').value || '').toLowerCase().trim();
    const scope = (document.getElementById('history-scope') || {}).value || 'all';
    const days = Number(document.getElementById('history-range').value);
    const reports = all.filter(r => {
        if (scope === 'mine' && r.mine === false) return false;
        if (scope === 'team' && r.mine !== false) return false;
        if (days && Date.now() - r.createdAt > days * 86400000) return false;
        const haystack = `${r.title} ${r.fileName} ${r.summary} ${r.owner} ${(r.speakerNames || []).join(' ')}`.toLowerCase();
        return query.split(/\s+/).every(term => haystack.includes(term));
    });
    const list = document.getElementById('history-list');
    list.replaceChildren();
    if (reports.length) reports.forEach(r => list.appendChild(meetingRow(r, true)));
    else if (all.length) list.appendChild(emptyState('search-x', 'No meetings match', 'Try a different search or date range.', false));
    else list.appendChild(emptyState('clock-3', 'No reports yet', 'Every analysis you run is saved here so you can open it again later.', true));
    document.getElementById('clear-history').hidden = !all.some(r => r.mine !== false);
    lucide.createIcons();
}

// ---------------------------------------------------------------------------
// Waveforms: idle on the upload screen, busy while analyzing
// ---------------------------------------------------------------------------
function buildWave(el, bars) {
    for (let i = 0; i < bars; i++) el.appendChild(document.createElement('span'));
    return Array.from(el.children);
}
const idleBars = buildWave(document.getElementById('idle-wave'), 21);
const busyBars = buildWave(document.getElementById('busy-wave'), 31);

function waveTween(bars, { min, max, speed }) {
    if (!animate) {
        bars.forEach((b, i) => { b.style.transform = `scaleY(${0.25 + 0.5 * Math.abs(Math.sin(i * 0.6))})`; });
        return null;
    }
    // Each bar breathes on its own random loop; a sine envelope keeps the middle taller.
    const tl = gsap.timeline({ paused: true });
    bars.forEach((bar, i) => {
        const envelope = 0.45 + 0.55 * Math.sin((i / (bars.length - 1)) * Math.PI);
        tl.to(bar, {
            scaleY: () => gsap.utils.random(min, max) * envelope,
            duration: () => gsap.utils.random(speed * 0.7, speed * 1.3),
            ease: 'sine.inOut', repeat: -1, yoyo: true, repeatRefresh: true
        }, i * 0.03);
    });
    return tl;
}
const idleWave = waveTween(idleBars, { min: 0.18, max: 0.75, speed: 0.9 });
const busyWave = waveTween(busyBars, { min: 0.2, max: 1, speed: 0.45 });

function updateWaves() {
    if (!idleWave) return;
    currentView === 'analyze' && !selectedFile ? idleWave.play() : idleWave.pause();
    currentView === 'loading' ? busyWave.play() : busyWave.pause();
}

// ---------------------------------------------------------------------------
// File selection
// ---------------------------------------------------------------------------
const dropZone = document.getElementById('drop-zone');
const fileInput = document.getElementById('audio');
const filePreview = document.getElementById('file-preview');
const uploadPrompt = document.getElementById('upload-prompt');
const btnAnalyze = document.getElementById('btn-analyze');

['dragenter', 'dragover', 'dragleave', 'drop'].forEach(name => {
    dropZone.addEventListener(name, e => { e.preventDefault(); e.stopPropagation(); }, false);
});
['dragenter', 'dragover'].forEach(name => dropZone.addEventListener(name, () => dropZone.classList.add('is-dragging')));
['dragleave', 'drop'].forEach(name => dropZone.addEventListener(name, () => dropZone.classList.remove('is-dragging')));

dropZone.addEventListener('drop', (e) => {
    const files = e.dataTransfer.files;
    if (files.length > 0) {
        fileInput.files = files;
        handleFileSelect({ target: fileInput });
    }
});

function formatSize(bytes) {
    return bytes >= 1024 * 1024 ? (bytes / (1024 * 1024)).toFixed(1) + ' MB' : Math.max(1, Math.round(bytes / 1024)) + ' KB';
}

function handleFileSelect(event) {
    const file = event.target.files[0];
    if (!file) return;
    selectedFile = file;

    document.getElementById('file-name').textContent = file.name;
    document.getElementById('file-size').textContent = formatSize(file.size);

    uploadPrompt.style.display = 'none';
    filePreview.classList.add('flex');
    updateAnalyzeButton();
    updateWaves();

    if (animate) gsap.fromTo(filePreview, { autoAlpha: 0, y: 10, scale: 0.97 }, { autoAlpha: 1, y: 0, scale: 1, duration: 0.5, clearProps: 'transform,visibility' });
}

function resetUpload() {
    fileInput.value = '';
    selectedFile = null;
    filePreview.classList.remove('flex');
    uploadPrompt.style.display = '';
    updateAnalyzeButton();
    updateWaves();
}

function clearFile(event) {
    event.preventDefault();
    event.stopPropagation();
    resetUpload();
    if (animate) gsap.fromTo(uploadPrompt, { autoAlpha: 0, y: 6 }, { autoAlpha: 1, y: 0, duration: 0.4, clearProps: 'transform,visibility' });
}

// ---------------------------------------------------------------------------
// Speakers. EAGLE diarization recognises voices it has heard before, so every
// speaker reads aloud for about 20 seconds. Samples are recorded here, turned
// into 16 kHz mono WAV in the browser and sent along with the meeting.
// ---------------------------------------------------------------------------
const MAX_SPEAKERS = 20;
const ENROLL_SECONDS = 20;
const MIN_ENROLL_SECONDS = 5;
const ENROLL_RATE = 16000;

const speakerList = document.getElementById('speaker-list');
const analyzeHint = document.getElementById('analyze-hint');
let speakers = [];        // { id, name, sample: Blob|null, url, duration, busy, el }
let nextSpeakerId = 1;
let recorder = null;      // { speaker, capture, stream, startedAt, timer }
const samplePlayer = new Audio();
let playingSpeaker = null;
let speakerDirectory = [];
let selectedAttendees = [];

function attendeeLabel(person) {
    return [person.username, person.companyTitle].filter(Boolean).join(' · ');
}

async function loadSpeakerDirectory() {
    try {
        speakerDirectory = await api('GET', '/api/directory');
        const available = new Set(speakerDirectory.map(person => person.id));
        selectedAttendees = selectedAttendees.filter(id => available.has(id));
        renderAttendees();
    } catch (error) { showToast(error.message, true); }
}

function roster() {
    return selectedAttendees.map(id => speakerDirectory.find(person => person.id === id)).filter(Boolean);
}

function renderAttendees() {
    const picker = document.getElementById('attendee-picker');
    const selected = picker.value;
    const available = speakerDirectory.filter(person => !selectedAttendees.includes(person.id));
    picker.replaceChildren(new Option(available.length ? 'Choose an enrolled attendee' : 'No enrolled attendees available', ''),
        ...available.map(person => new Option(attendeeLabel(person), person.id)));
    if (available.some(person => String(person.id) === selected)) picker.value = selected;
    const people = roster();
    document.getElementById('meeting-attendees').replaceChildren(...people.map(person => {
        const row = el('div', 'row');
        const remove = el('button', 'btn btn-quiet', 'Remove');
        remove.type = 'button';
        remove.setAttribute('aria-label', 'Remove ' + person.username);
        remove.onclick = () => {
            selectedAttendees = selectedAttendees.filter(id => id !== person.id);
            renderAttendees();
        };
        row.append(el('span', '', attendeeLabel(person)), remove);
        return row;
    }));
    const reviewer = document.getElementById('meeting-reviewer');
    const previous = reviewer.value;
    const executives = people.filter(person => person.roleId === 2);
    reviewer.replaceChildren(new Option('Choose an executive', ''),
        ...executives.map(person => new Option(attendeeLabel(person), person.id)));
    if (executives.length === 1) reviewer.value = executives[0].id;
    else if (executives.some(person => String(person.id) === previous)) reviewer.value = previous;
    document.getElementById('reviewer-row').hidden = executives.length === 0;
    refreshSpeakers();
}

function addAttendee() {
    const chosen = Number(document.getElementById('attendee-picker').value);
    if (!chosen || selectedAttendees.includes(chosen) || speakers.length + selectedAttendees.length >= MAX_SPEAKERS) return;
    selectedAttendees.push(chosen);
    renderAttendees();
}

function speakerInitial(name) {
    const first = [...(name || '').trim()][0];
    return first ? first.toUpperCase() : '?';
}

function addSpeaker(focus = true) {
    if (speakers.length + selectedAttendees.length >= MAX_SPEAKERS) return;
    const s = { id: nextSpeakerId++, name: `Speaker ${speakers.length + 1}`, sample: null, url: null, duration: 0, busy: false };

    const block = document.createElement('div');
    block.className = 'speaker-block';
    block.innerHTML = `
        <div class="speaker-row">
            <div class="avatar" aria-hidden="true"></div>
            <input class="speaker-name" type="text" maxlength="40" autocomplete="off" aria-label="Speaker name">
            <span class="sample-status num"></span>
            <div class="speaker-actions">
                <button type="button" class="btn btn-secondary btn-record"></button>
                <button type="button" class="btn icon-btn btn-play" aria-label="Play voice sample"><i data-lucide="play"></i></button>
                <button type="button" class="btn icon-btn btn-remove" aria-label="Remove speaker"><i data-lucide="trash-2"></i></button>
            </div>
        </div>
        <div class="rec-meter" aria-hidden="true"><span></span></div>`;

    s.el = {
        block,
        avatar: block.querySelector('.avatar'),
        input: block.querySelector('.speaker-name'),
        status: block.querySelector('.sample-status'),
        record: block.querySelector('.btn-record'),
        play: block.querySelector('.btn-play'),
        remove: block.querySelector('.btn-remove'),
        meter: block.querySelector('.rec-meter span')
    };
    s.el.input.value = s.name;
    s.el.input.addEventListener('input', () => { s.name = s.el.input.value; refreshSpeakers(); });
    s.el.record.addEventListener('click', () => toggleRecording(s));
    s.el.play.addEventListener('click', () => togglePlayback(s));
    s.el.remove.addEventListener('click', () => removeSpeaker(s));

    speakers.push(s);
    speakerList.appendChild(block);
    refreshSpeakers();
    lucide.createIcons();

    if (animate) gsap.fromTo(block, { autoAlpha: 0, y: -6 }, { autoAlpha: 1, y: 0, duration: 0.35, clearProps: 'transform,visibility' });
    if (focus) s.el.input.select();
}

function removeSpeaker(s) {
    if (recorder && recorder.speaker === s) cancelRecording();
    if (playingSpeaker === s) stopPlayback();
    if (s.url) URL.revokeObjectURL(s.url);
    speakers = speakers.filter(x => x !== s);
    s.el.block.remove();
    refreshSpeakers();
}

function speakerProblems() {
    const people = roster();
    const names = [...people.map(person => person.username), ...speakers.map(s => s.name.trim())];
    const missing = speakers.filter(s => !s.sample).map(s => s.name.trim() || 'every speaker');
    if (!names.length) return 'Add at least one attendee or guest speaker.';
    if (document.body.dataset.role === '2' && !selectedAttendees.includes(Number(document.body.dataset.userId))) {
        return 'Add your enrolled voice as an attendee.';
    }
    if (people.filter(person => person.roleId === 2).length > 1 && !document.getElementById('meeting-reviewer').value) {
        return 'Choose an attending executive to review the report.';
    }
    if (names.some(n => !n)) return 'Give every speaker a name.';
    if (new Set(names.map(n => n.toLowerCase())).size !== names.length) return 'Two speakers have the same name';
    if (recorder || speakers.some(s => s.busy)) return 'Finish the recording first.';
    if (missing.length) return `Record a voice sample for ${missing.slice(0, 2).join(' and ')}${missing.length > 2 ? ` and ${missing.length - 2} more` : ''}`;
    return '';
}

function updateAnalyzeButton() {
    const problem = !selectedFile ? 'Choose the meeting recording' : speakerProblems();
    btnAnalyze.disabled = Boolean(problem);
    analyzeHint.textContent = problem;
}

// Redraw every speaker row from its state.
function refreshSpeakers() {
    const names = speakers.map(s => s.name.trim().toLowerCase());
    speakers.forEach((s, i) => {
        const isRecording = recorder && recorder.speaker === s;
        const otherBusy = (recorder && !isRecording) || s.busy;
        const { avatar, input, status, record, play, remove, block } = s.el;

        avatar.style.background = speakerColors[i % speakerColors.length];
        avatar.textContent = speakerInitial(s.name);
        input.setAttribute('aria-invalid', String(!s.name.trim() || names.indexOf(s.name.trim().toLowerCase()) !== i));

        block.classList.toggle('is-recording', Boolean(isRecording));
        status.className = 'sample-status num' + (isRecording ? ' is-recording' : s.sample ? ' is-ready' : '');
        if (s.busy) status.textContent = 'Processing…';
        else if (isRecording) status.textContent = `${formatTime(recorderElapsed())} / ${formatTime(ENROLL_SECONDS)}`;
        else status.textContent = s.sample ? `${formatTime(s.duration)} recorded` : 'No voice sample';

        record.disabled = Boolean(otherBusy);
        record.classList.toggle('is-recording', Boolean(isRecording));
        record.innerHTML = isRecording ? '<span class="rec-dot"></span>Stop'
            : `<i data-lucide="mic"></i>${s.sample ? 'Re-record' : 'Record'}`;
        record.setAttribute('aria-label', isRecording ? `Stop recording ${s.name}` : `Record a voice sample for ${s.name || 'this speaker'}`);

        play.hidden = !s.sample || isRecording;
        play.innerHTML = `<i data-lucide="${playingSpeaker === s ? 'square' : 'play'}"></i>`;
        remove.disabled = Boolean(isRecording || s.busy);
    });
    const full = speakers.length + selectedAttendees.length >= MAX_SPEAKERS;
    document.getElementById('add-speaker').disabled = full;
    document.getElementById('add-attendee').disabled = full || speakerDirectory.length === selectedAttendees.length;
    lucide.createIcons();
    updateAnalyzeButton();
}

function recorderElapsed() {
    return recorder ? (performance.now() - recorder.startedAt) / 1000 : 0;
}

async function toggleRecording(s) {
    if (recorder) {
        if (recorder.speaker === s) stopRecording();
        return;
    }
    if (!navigator.mediaDevices?.getUserMedia || !(window.AudioContext || window.webkitAudioContext)) {
        showToast('This browser cannot record audio. Try a current Chrome, Edge, Firefox or Safari.', true);
        return;
    }
    stopPlayback();

    let stream;
    try {
        // Keep the voice as natural as possible: the meeting recording will not be noise-suppressed either.
        stream = await navigator.mediaDevices.getUserMedia({
            audio: { channelCount: 1, echoCancellation: false, noiseSuppression: false, autoGainControl: true }
        });
    } catch (err) {
        showToast(err && err.name === 'NotAllowedError'
            ? 'Microphone access is blocked. Allow it from the address bar and try again.'
            : 'No microphone was found.', true);
        return;
    }

    const capture = createPcmCapture(stream);
    const rec = { speaker: s, capture, stream, startedAt: performance.now(), timer: null, cancelled: false };
    recorder = rec;
    capture.onstop = () => finishRecording(rec);

    recorder.timer = setInterval(() => {
        const elapsed = recorderElapsed();
        s.el.meter.style.width = `${Math.min(100, (elapsed / ENROLL_SECONDS) * 100)}%`;
        s.el.status.textContent = `${formatTime(elapsed)} / ${formatTime(ENROLL_SECONDS)}`;
        if (elapsed >= ENROLL_SECONDS) stopRecording();
    }, 200);
    s.el.meter.style.width = '0%';
    refreshSpeakers();
}

function stopRecording() {
    if (!recorder || recorder.capture.state === 'inactive') return;
    recorder.duration = recorderElapsed();
    clearInterval(recorder.timer);
    recorder.capture.stop(); // finishRecording runs from onstop
}

function cancelRecording() {
    if (!recorder) return;
    recorder.cancelled = true;
    stopRecording();
}

async function finishRecording(rec) {
    if (!rec) return;
    rec.stream.getTracks().forEach(t => t.stop());
    recorder = null;
    const s = rec.speaker;

    if (rec.cancelled) { refreshSpeakers(); return; }
    if (rec.duration < MIN_ENROLL_SECONDS) {
        refreshSpeakers();
        showToast(`Keep reading for at least ${MIN_ENROLL_SECONDS} seconds; 20 is best.`, true);
        return;
    }

    s.busy = true;
    refreshSpeakers();
    try {
        const wav = pcmToWav16k(rec.capture.pcm, rec.capture.sampleRate);
        if (!speakers.includes(s)) return; // removed while processing
        // Check the audio that was actually captured, not the clock.
        if (wav.duration < MIN_ENROLL_SECONDS) {
            showToast(`Only ${wav.duration.toFixed(1)} s of audio was captured. Please record again; 20 seconds is best.`, true);
            return;
        }
        if (s.url) URL.revokeObjectURL(s.url);
        s.sample = wav.blob;
        s.duration = wav.duration;
        s.url = URL.createObjectURL(wav.blob);
    } catch (err) {
        console.error(err);
        showToast('Could not process the recording. Please record again.', true);
    } finally {
        s.busy = false;
        refreshSpeakers();
    }
}

// Raw PCM capture. No codec is involved (MediaRecorder + decodeAudioData fails in some embedded browsers,
// e.g. VS Code's), so it works wherever the microphone does.
// shortcut: ScriptProcessorNode is deprecated but works everywhere; move to AudioWorklet if browsers drop it.
function createPcmCapture(stream) {
    const ctx = new (window.AudioContext || window.webkitAudioContext)();
    const source = ctx.createMediaStreamSource(stream);
    const node = ctx.createScriptProcessor(4096, 1, 1);
    const capture = {
        state: 'recording', sampleRate: ctx.sampleRate, pcm: [], onstop: null,
        stop() {
            if (this.state === 'inactive') return;
            this.state = 'inactive';
            source.disconnect(); node.disconnect(); node.onaudioprocess = null;
            ctx.close();
            if (this.onstop) this.onstop();
        }
    };
    node.onaudioprocess = e => capture.pcm.push(new Float32Array(e.inputBuffer.getChannelData(0)));
    source.connect(node);
    node.connect(ctx.destination); // required for the callback to fire; the output buffer stays silent
    return capture;
}

// Mono Float32 chunks at the device rate -> 16 kHz mono WAV (box-filter downsample).
function pcmToWav16k(chunks, rate) {
    const total = chunks.reduce((n, c) => n + c.length, 0);
    if (!total) throw new Error('No audio was captured');
    const input = new Float32Array(total);
    let at = 0;
    chunks.forEach(c => { input.set(c, at); at += c.length; });
    const ratio = rate / ENROLL_RATE;
    const out = new Float32Array(Math.floor(total / ratio));
    for (let i = 0; i < out.length; i++) {
        const from = Math.floor(i * ratio), to = Math.min(total, Math.max(from + 1, Math.floor((i + 1) * ratio)));
        let sum = 0;
        for (let j = from; j < to; j++) sum += input[j];
        out[i] = sum / (to - from);
    }
    return { blob: encodeWav(out, ENROLL_RATE), duration: out.length / ENROLL_RATE };
}

function encodeWav(samples, rate) {
    const view = new DataView(new ArrayBuffer(44 + samples.length * 2));
    const text = (offset, str) => { for (let i = 0; i < str.length; i++) view.setUint8(offset + i, str.charCodeAt(i)); };
    text(0, 'RIFF'); view.setUint32(4, 36 + samples.length * 2, true); text(8, 'WAVE');
    text(12, 'fmt '); view.setUint32(16, 16, true); view.setUint16(20, 1, true); view.setUint16(22, 1, true);
    view.setUint32(24, rate, true); view.setUint32(28, rate * 2, true); view.setUint16(32, 2, true); view.setUint16(34, 16, true);
    text(36, 'data'); view.setUint32(40, samples.length * 2, true);
    for (let i = 0; i < samples.length; i++) {
        const v = Math.max(-1, Math.min(1, samples[i]));
        view.setInt16(44 + i * 2, v < 0 ? v * 0x8000 : v * 0x7fff, true);
    }
    return new Blob([view], { type: 'audio/wav' });
}

function togglePlayback(s) {
    if (playingSpeaker === s) { stopPlayback(); return; }
    stopPlayback();
    if (!s.url) return;
    playingSpeaker = s;
    samplePlayer.src = s.url;
    samplePlayer.play().catch(() => stopPlayback());
    refreshSpeakers();
}

function stopPlayback() {
    if (!playingSpeaker) return;
    samplePlayer.pause();
    playingSpeaker = null;
    refreshSpeakers();
}
samplePlayer.addEventListener('ended', stopPlayback);

// ---------------------------------------------------------------------------
// Analysis. The request keeps running while the user moves between pages.
// ---------------------------------------------------------------------------
function setStep(id, state) {
    const step = document.getElementById(id);
    step.classList.remove('is-active', 'is-done');
    if (state) step.classList.add(`is-${state}`);
    const icon = { active: 'loader-circle', done: 'check-circle-2' }[state] || 'circle';
    step.querySelector('.step-icon').innerHTML = `<i data-lucide="${icon}"${state === 'active' ? ' class="spin"' : ''}></i>`;
    lucide.createIcons();
    if (animate && state === 'done' && currentView === 'loading') {
        gsap.fromTo(step.querySelector('.step-icon'), { scale: 0.5 }, { scale: 1, duration: 0.5, ease: 'back.out(2.5)' });
    }
}

let statusInterval;

function startProgress(fileName) {
    const statuses = ['Aligning audio…', 'Transcribing speech…', 'Matching voices to speakers…', 'Writing the summary…', 'Finishing the report…'];
    let i = 0;
    const statusEl = document.getElementById('loading-status');
    statusEl.textContent = statuses[0];
    document.getElementById('loading-file').textContent = fileName;
    setStep('step-transcribe', 'active');
    setStep('step-summary', null);

    // The backend does not report progress, so these messages are paced, not measured.
    statusInterval = setInterval(() => {
        i = Math.min(i + 1, statuses.length - 1);
        const text = statuses[i];
        if (animate && currentView === 'loading') {
            gsap.timeline()
                .to(statusEl, { autoAlpha: 0, y: -6, duration: 0.2, ease: 'power2.in' })
                .call(() => { statusEl.textContent = text; })
                .fromTo(statusEl, { autoAlpha: 0, y: 6 }, { autoAlpha: 1, y: 0, duration: 0.35, clearProps: 'transform,visibility' });
        } else {
            statusEl.textContent = text;
        }
        if (i === 3) {
            setStep('step-transcribe', 'done');
            setStep('step-summary', 'active');
        }
    }, 4000);
}

function stopProgress() {
    clearInterval(statusInterval);
    setStep('step-transcribe', null);
    setStep('step-summary', null);
}

function buildReport(data, fileName) {
    const base = {
        id: String(data.meeting_id || Date.now()),
        title: fileName.replace(/\.[^.]+$/, ''),
        fileName,
        createdAt: Date.now(),
        summary: data.summary || '',
        mine: true,
        owner: '',
        alignmentError: Boolean(data.alignment_error)
    };
    if (data.meeting_id) {
        // Saved on the server: the full report (with line ids for editing) loads when it is opened.
        const turns = data.speaker_transcript?.length ? data.speaker_transcript : [];
        const ends = turns.map(l => Number(l.end)).filter(Number.isFinite);
        return { ...base, duration: ends.length ? Math.max(...ends) : 0,
                 speakers: new Set(turns.map(l => l.speaker).filter(x => x && x !== 'UNKNOWN')).size };
    }
    const lines = (data.speaker_transcript?.length ? data.speaker_transcript : (data.transcript || []))
        .map(l => ({ speaker: l.speaker, start: l.start, end: l.end, text: l.text || '' }));
    const ends = lines.map(l => Number(l.end)).filter(Number.isFinite);
    return {
        ...base, lines, unsaved: true, speakerList: [],
        decisions: data.decisions || [],
        actionItems: (data.action_items || []).map(a => ({
            description: a.description, responsiblePerson: a.responsible_person, deadline: a.deadline })),
        duration: ends.length ? Math.max(...ends) : 0,
        speakers: new Set(lines.map(l => l.speaker).filter(s => s && s !== 'UNKNOWN')).size,
        speakerNames: Array.isArray(data.speakers) ? data.speakers : [],
        alignmentError: Boolean(data.alignment_error)
    };
}

async function analyze() {
    if (job) { switchView('loading'); return; }
    if (!selectedFile) {
        showToast('Choose an audio file first.', true);
        return;
    }
    const problem = speakerProblems();
    if (problem) { showToast(problem, true); return; }
    stopPlayback();

    const file = selectedFile;
    job = { fileName: file.name };
    setNavBusy(true);
    startProgress(file.name);
    switchView('loading');

    const formData = new FormData();
    formData.append('audio', file);
    formData.append('keep_audio', document.getElementById('keep-audio').checked ? '1' : '0');
    selectedAttendees.forEach(id => formData.append('attendee_id', id));
    formData.append('reviewer_id', document.getElementById('meeting-reviewer').value);
    speakers.forEach(s => {
        formData.append('speaker_name', s.name.trim());
        formData.append('speaker_sample', s.sample, `speaker-${s.id}.wav`);
    });

    try {
        const res = await fetch('/analyze', { method: 'POST', body: formData });
        let data;
        try { data = await res.json(); } catch { throw new Error(`The server returned an unexpected response (${res.status}).`); }
        if (res.status === 401) { location.href = '/login'; return; }
        if (!res.ok) throw new Error(data.error || 'Analysis failed.');

        const report = buildReport(data, file.name);
        addReport(report, Boolean(data.meeting_id));
        latestReportId = report.id;
        job = null;
        stopProgress();
        setNavBusy(false);
        resetUpload();
        selectedAttendees = [];
        renderAttendees();

        if (currentView === 'loading') {
            openReport(report.id, false);
            showToast('Analysis complete');
        } else {
            // The user went elsewhere: leave them there and offer the report.
            currentReport = report;
            setNavNews(true);
            showToast(`Report ready: ${report.fileName}`, false, true);
            if (currentView === 'dashboard') renderDashboard();
            if (currentView === 'history') renderHistory();
        }
        if (report.alignmentError) setTimeout(() => showToast('Word alignment failed; showing the raw transcript.', true), 4200);
    } catch (error) {
        job = null;
        stopProgress();
        setNavBusy(false);
        if (currentView === 'loading') switchView('analyze');
        showToast(error.message || 'Analysis failed.', true);
        console.error(error);
    }
}

// ---------------------------------------------------------------------------
// Report page
// ---------------------------------------------------------------------------
const speakerColors = ['#0a7c76', '#5856d6', '#c2185b', '#b25000', '#0062cc', '#6e4fa3'];

// names: the enrolled speaker names, in the order they were added (EAGLE reports).
function formatSpeakerName(rawName, names = []) {
    if (!rawName || rawName === 'UNKNOWN') return { name: 'Unknown Speaker', index: 0, initial: '?' };
    const enrolled = names.indexOf(rawName);
    if (enrolled !== -1) return { name: rawName, index: enrolled, initial: speakerInitial(rawName) };
    // Older reports from pyannote use SPEAKER_00, SPEAKER_01…
    const match = rawName.match(/SPEAKER_(\d+)/i);
    if (match) {
        const num = parseInt(match[1], 10);
        return { name: `Speaker ${num + 1}`, index: num, initial: String(num + 1) };
    }
    return { name: rawName, index: 0, initial: speakerInitial(rawName) };
}

function escapeHtml(str) {
    return String(str).replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
}

function formatTime(secs) {
    const m = Math.floor(secs / 60);
    const s = Math.floor(secs % 60).toString().padStart(2, '0');
    return `${m}:${s}`;
}

function openLatestReport() {
    if (latestReportId) openReport(latestReportId, false);
}

async function openReport(id, fromHistory) {
    const report = await getReport(id);
    if (!report) { showToast('That report is no longer saved.', true); return; }
    currentReport = { ...report, fromHistory };
    renderReport(currentReport);
    if (id === latestReportId) setNavNews(false);
    switchView('results');
}

function setParagraphs(el, text) {
    el.replaceChildren(...(text || 'No summary returned.').split('\n').filter(p => p.trim()).map(p => {
        const node = document.createElement('p');
        node.textContent = p.trim();
        return node;
    }));
}

function renderReport(report) {
    clearTranscriptReview();
    const mine = report.mine !== false;
    document.getElementById('report-title').textContent = report.title || report.fileName;
    document.getElementById('report-meta').textContent =
        `${report.fileName}, ${reportMeta(report)}${mine ? '' : `, uploaded by ${report.owner}`}`;
    document.querySelectorAll('#view-results [data-owner]').forEach(b => { b.hidden = !mine || report.unsaved; });
    renderInsightReview(report);
    document.querySelector('.export-group').classList.toggle('with-divider', mine && !report.unsaved);
    document.getElementById('summary-editor').hidden = true;
    document.getElementById('summary').hidden = false;
    setParagraphs(document.getElementById('summary'), report.summary);

    const decisions = document.getElementById('decisions');
    const decisionEdits = report.insightEdits || [];
    decisions.replaceChildren(...(report.decisions?.length
        ? report.decisions.map(d => {
            const row = el('li', '', d);
            const edit = decisionEdits.find(e => e.after.decisions.includes(d) && !e.before.decisions.includes(d));
            if (edit) row.append(reviewedLabel(edit));
            return row;
        })
        : [el('li', 'insight-empty', !report.canReview && !report.insightsPublished
            ? 'Decisions not assigned yet. Wait for the executive to publish.' : 'No decisions recorded.')]));

    const items = document.getElementById('action-items');
    items.replaceChildren(...(report.actionItems?.length
        ? report.actionItems.map(a => {
            const row = el('div', 'action-row');
            const meta = el('div', 'action-meta');
            // dir="auto": an Arabic name or deadline must not scramble the English label next to it.
            const field = (label, value) => {
                const span = el('span', '');
                const val = el('span', '', value || 'Not specified');
                val.dir = 'auto';
                span.append(el('b', '', label), val);
                return span;
            };
            meta.append(field('Responsible', a.responsiblePerson), field('Deadline', a.deadline));
            const text = el('div', '', a.description);
            text.dir = 'auto';
            const heading = el('div', 'action-heading');
            heading.append(text);
            if (a.reviewReference?.source) {
                const source = el('button', 'btn btn-quiet action-source', 'View transcript');
                source.type = 'button';
                source.setAttribute('aria-label', 'View transcript for ' + a.description);
                source.onclick = () => showTranscriptReview(a.reviewReference);
                heading.append(source);
            } else if (a.reviewReference) {
                heading.append(reviewedLabel(a.reviewReference));
            }
            row.append(heading, meta);
            return row;
        })
        : [el('div', 'insight-empty', !report.canReview && !report.insightsPublished
            ? 'Action items not assigned yet. Wait for the executive to publish.' : 'No action items recorded.')]));

    const transcriptDiv = document.getElementById('transcript');
    transcriptDiv.replaceChildren();
    document.getElementById('transcript-search').value = '';
    document.getElementById('no-matches').style.display = 'none';
    const editable = mine && !report.unsaved;
    const playable = setupPlayer(report);

    report.lines.forEach(line => {
        const speaker = formatSpeakerName(line.speaker, report.speakerNames);
        const position = (report.speakerList || []).findIndex(s => s.id === line.speakerId);
        const colorIndex = position >= 0 ? position : speaker.index;
        const color = speakerColors[colorIndex % speakerColors.length];

        const card = document.createElement('div');
        card.className = 'transcript-card';
        if (line.id != null) card.dataset.lineId = line.id;
        card._line = line;

        const avatar = document.createElement('div');
        avatar.className = 'avatar';
        avatar.style.background = color;
        avatar.textContent = speaker.initial;

        const body = document.createElement('div');
        body.className = 'transcript-body';
        const meta = document.createElement('div');
        meta.className = 'transcript-meta';

        const badge = document.createElement(editable ? 'button' : 'span');
        badge.className = 'speaker-badge';
        badge.style.color = color;
        badge.textContent = speaker.name;
        badge.setAttribute('data-original-text', speaker.name);
        if (editable) {
            badge.type = 'button';
            badge.title = 'Rename this speaker';
            badge.setAttribute('aria-label', `Rename speaker ${speaker.name}`);
            badge.onclick = () => renameSpeaker(line);
        }

        const timing = document.createElement('span');
        timing.className = 'transcript-time num';
        timing.dir = 'ltr'; // keep "start – end" in reading order inside the RTL transcript
        if (Number.isFinite(Number(line.start)) && Number.isFinite(Number(line.end))) {
            timing.textContent = `${formatTime(line.start)} – ${formatTime(line.end)}`;
        }

        const text = document.createElement('p');
        text.className = 'transcript-text';
        text.textContent = line.text;
        text.setAttribute('data-original-text', line.text);

        meta.append(badge, timing);
        if (playable && hasTimes(line)) {
            const play = el('button', 'icon-btn line-play');
            play.type = 'button';
            play.setAttribute('aria-label', `Play what ${speaker.name} said at ${timing.textContent}`);
            play.title = 'Play this line';
            play.innerHTML = '<i data-lucide="play"></i>';
            play.onclick = () => playRange(Number(line.start), Number(line.end));
            meta.appendChild(play);
        }
        if (editable) {
            const edit = el('button', 'btn btn-quiet card-edit', 'Edit');
            edit.type = 'button';
            edit.setAttribute('aria-label', `Edit text of ${speaker.name} at ${timing.textContent || 'this line'}`);
            edit.onclick = () => editLine(line, body, text, edit);
            meta.appendChild(edit);
        }
        body.append(meta, text);
        card.append(avatar, body);
        transcriptDiv.appendChild(card);
    });

    if (animate) {
        gsap.from(Array.from(transcriptDiv.children).slice(0, 10), {
            autoAlpha: 0, y: 4, duration: 0.2, stagger: 0.02, clearProps: 'transform,visibility'
        });
    }
    lucide.createIcons();
}

// ---------------------------------------------------------------------------
// Playback: play a line, play a selection, light up the word being spoken
// ---------------------------------------------------------------------------
const audioEl = document.getElementById('meeting-audio');
const bubble = document.getElementById('play-selection');
let stopAt = null;        // seconds: pause here (playing a line or a selection)
let spokenCard = null;    // transcript card whose words are wrapped in spans right now
let spokenWord = null;
let bubbleRange = null;   // [start, end] seconds of the current selection

function hasTimes(line) {
    return Number.isFinite(Number(line.start)) && Number.isFinite(Number(line.end)) && Number(line.end) > Number(line.start);
}

function setupPlayer(report) {
    stopAudio();
    hideBubble();
    const playable = Boolean(report.hasAudio && !report.unsaved);
    document.getElementById('player').hidden = !playable;
    if (playable) {
        audioEl.src = `/api/reports/${encodeURIComponent(report.id)}/audio`;
    } else {
        audioEl.removeAttribute('src');
        audioEl.load();
    }
    document.getElementById('player-time').textContent = '0:00';
    document.getElementById('player-seek').value = 0;
    return playable;
}

function stopAudio() {
    if (!audioEl.paused) audioEl.pause();
    stopAt = null;
    clearSpoken();
}

function playRange(start, end) {
    if (!audioEl.src) return;
    stopAt = end;
    audioEl.currentTime = Math.max(0, start);
    audioEl.play().catch(() => showToast("The recording couldn't be played in this browser.", true));
}

function togglePlayer() {
    if (audioEl.paused) { stopAt = null; audioEl.play().catch(() => showToast("The recording couldn't be played in this browser.", true)); }
    else audioEl.pause();
}

function seekPlayer(value) {
    stopAt = null;
    audioEl.currentTime = Number(value);
}

// The aligned words of a line, if its text still matches them one-to-one (an edited line may not).
function lineWords(line) {
    const words = (line.text || '').split(/\s+/).filter(Boolean);
    return Array.isArray(line.wordTimes) && line.wordTimes.length === words.length ? words : null;
}

function clearSpoken() {
    if (spokenCard) {
        spokenCard.classList.remove('is-playing');
        const text = spokenCard.querySelector('.transcript-text');
        if (text && !text.hidden) { text.textContent = text.getAttribute('data-original-text'); }
        spokenCard = null;
        spokenWord = null;
        if (document.getElementById('transcript-search').value.trim()) filterTranscript();
    }
}

function markSpoken(t) {
    const cards = document.querySelectorAll('#transcript .transcript-card');
    const card = Array.from(cards).find(c => c._line && hasTimes(c._line) && t >= Number(c._line.start) && t < Number(c._line.end));
    if (card !== spokenCard) {
        clearSpoken();
        if (!card) return;
        spokenCard = card;
        card.classList.add('is-playing');
        const text = card.querySelector('.transcript-text');
        const words = lineWords(card._line);
        if (words && !text.hidden) {
            text.replaceChildren(...words.flatMap((w, i) => {
                const span = el('span', 'word', w);
                return i ? [document.createTextNode(' '), span] : [span];
            }));
        }
        const box = document.getElementById('transcript');
        const top = card.offsetTop - box.offsetTop;
        if (top < box.scrollTop || top > box.scrollTop + box.clientHeight - 60) box.scrollTo({ top: top - 40, behavior: reduceMotion ? 'auto' : 'smooth' });
    }
    const times = card?._line.wordTimes;
    const spans = card?.querySelectorAll('.word');
    if (!spans?.length || !times) return;
    let index = -1;
    for (let i = 0; i < times.length && times[i][0] <= t; i++) index = i;
    const word = spans[index] || null;
    if (word !== spokenWord) {
        spokenWord?.classList.remove('is-spoken');
        word?.classList.add('is-spoken');
        spokenWord = word;
    }
}

audioEl.addEventListener('timeupdate', () => {
    const t = audioEl.currentTime;
    if (stopAt != null && t >= stopAt) { audioEl.pause(); stopAt = null; }
    document.getElementById('player-time').textContent = formatTime(t);
    document.getElementById('player-seek').value = t;
    if (!audioEl.paused) markSpoken(t);
});
audioEl.addEventListener('loadedmetadata', () => {
    document.getElementById('player-seek').max = audioEl.duration || 0;
    document.getElementById('player-duration').textContent = formatTime(audioEl.duration || 0);
});
['play', 'pause', 'ended'].forEach(type => audioEl.addEventListener(type, () => {
    if (type === 'play') clearTranscriptReview();
    const playing = !audioEl.paused;
    const btn = document.getElementById('player-toggle');
    btn.innerHTML = `<i data-lucide="${playing ? 'pause' : 'play'}"></i>`;
    btn.setAttribute('aria-label', playing ? 'Pause recording' : 'Play recording');
    lucide.createIcons();
    if (!playing) clearSpoken();
}));
audioEl.addEventListener('error', () => {
    if (audioEl.getAttribute('src')) document.getElementById('player').hidden = true;
});

// Time (seconds) at a character position inside a line's text: exact when the words are aligned, else proportional.
function timeAt(card, node, offset, isEnd) {
    const line = card._line;
    const textEl = card.querySelector('.transcript-text');
    const range = document.createRange();
    range.setStart(textEl, 0);
    range.setEnd(node, offset);
    const pos = range.toString().length;
    const words = lineWords(line);
    if (words) {
        let charEnd = 0;
        for (let i = 0; i < words.length; i++) {
            const charStart = line.text.indexOf(words[i], charEnd);
            charEnd = charStart + words[i].length;
            // The end of a selection that stops just before a word belongs to the previous word.
            if (isEnd ? pos <= charEnd : pos < charEnd) return line.wordTimes[i][isEnd ? 1 : 0];
        }
        return line.wordTimes[words.length - 1][1];
    }
    const share = Math.min(1, pos / Math.max(1, line.text.length));
    return Number(line.start) + share * (Number(line.end) - Number(line.start));
}

function hideBubble() {
    bubble.hidden = true;
    bubbleRange = null;
}

function updateBubble() {
    const sel = window.getSelection();
    if (!audioEl.getAttribute('src') || !sel.rangeCount || sel.isCollapsed) { hideBubble(); return; }
    const range = sel.getRangeAt(0);
    const cardOf = node => (node.nodeType === 1 ? node : node.parentElement)?.closest('#transcript .transcript-card');
    const textOf = node => (node.nodeType === 1 ? node : node.parentElement)?.closest('.transcript-text');
    if (chatPanel && !chatPanel.hidden && chatPanel.contains(range.commonAncestorContainer)) { hideBubble(); return; }
    const startCard = cardOf(range.startContainer), endCard = cardOf(range.endContainer);
    if (!startCard || !endCard || !textOf(range.startContainer) || !textOf(range.endContainer)
        || !hasTimes(startCard._line) || !hasTimes(endCard._line)) { hideBubble(); return; }
    const start = timeAt(startCard, range.startContainer, range.startOffset, false);
    const end = timeAt(endCard, range.endContainer, range.endOffset, true);
    if (!(end > start)) { hideBubble(); return; }
    bubbleRange = [start, end];
    const rect = range.getBoundingClientRect();
    bubble.hidden = false;
    const width = bubble.offsetWidth;
    bubble.style.left = `${Math.min(window.innerWidth - width - 8, Math.max(8, rect.left + rect.width / 2 - width / 2))}px`;
    bubble.style.top = `${rect.top > 48 ? rect.top - 40 : rect.bottom + 8}px`;
    bubble.setAttribute('aria-label', `Play the selected words (${formatTime(start)} to ${formatTime(end)})`);
}

function playSelection() {
    const range = bubbleRange;
    window.getSelection().removeAllRanges(); // otherwise the bubble returns on the next selection change
    hideBubble();
    if (range) playRange(range[0], range[1]);
}

document.addEventListener('selectionchange', () => { if (currentView === 'results') updateBubble(); });
mainEl.addEventListener('scroll', hideBubble, { passive: true });
document.getElementById('transcript').addEventListener('scroll', hideBubble, { passive: true });

// Re-read the saved report after a change so the page shows exactly what the server stored.
function adoptReport(full) {
    reportCache = reportCache.map(r => r.id === full.id ? full : r);
    currentReport = { ...full, fromHistory: currentReport?.fromHistory };
    renderReport(currentReport);
}

async function renameMeeting() {
    const title = prompt('Meeting title', currentReport.title || currentReport.fileName);
    if (title === null || !title.trim()) return;
    try { adoptReport(await api('PATCH', `/api/reports/${currentReport.id}`, { title })); showToast('Title saved'); }
    catch (error) { showToast(error.message, true); }
}

async function renameSpeaker(line) {
    const current = formatSpeakerName(line.speaker).name;
    const label = prompt(`New name for ${current} (applies to every line they speak)`, current);
    if (label === null || !label.trim()) return;
    try {
        await api('PATCH', `/api/reports/${currentReport.id}/speakers/${line.speakerId}`, { label });
        adoptReport(await api('GET', `/api/reports/${currentReport.id}`));
        showToast('Speaker renamed');
    } catch (error) { showToast(error.message, true); }
}

function editLine(line, body, textEl, editBtn) {
    const editor = el('div', 'line-editor');
    const area = el('textarea', 'field area arabic');
    area.value = line.text;
    area.dir = 'auto';
    area.setAttribute('aria-label', 'Edit transcript text');
    const actions = el('div', 'editor-actions');
    const cancel = el('button', 'btn btn-secondary', 'Cancel');
    const save = el('button', 'btn btn-primary', 'Save');
    cancel.type = save.type = 'button';
    cancel.onclick = () => { editor.remove(); textEl.hidden = false; editBtn.hidden = false; };
    save.onclick = async () => {
        try {
            await api('PATCH', `/api/reports/${currentReport.id}/segments/${line.id}`, { text: area.value });
            adoptReport(await api('GET', `/api/reports/${currentReport.id}`));
            showToast('Line saved');
        } catch (error) { showToast(error.message, true); }
    };
    actions.append(cancel, save);
    editor.append(area, actions);
    textEl.hidden = true;
    editBtn.hidden = true;
    body.appendChild(editor);
    area.focus();
}

function editSummary() {
    document.getElementById('summary-text').value = currentReport.summary || '';
    document.getElementById('summary').hidden = true;
    document.getElementById('summary-editor').hidden = false;
    document.getElementById('summary-text').focus();
}
function cancelSummary() {
    document.getElementById('summary-editor').hidden = true;
    document.getElementById('summary').hidden = false;
}
async function saveSummary() {
    try {
        adoptReport(await api('PATCH', `/api/reports/${currentReport.id}`, { summary: document.getElementById('summary-text').value }));
        showToast('Summary saved');
    } catch (error) { showToast(error.message, true); }
}

async function regenerateReport() {
    if (!confirm('Regenerate the summary and draft decisions and action items? Previously published decisions and action items stay visible until you publish again.')) return;
    const btn = document.getElementById('btn-regenerate');
    btn.disabled = true;
    btn.setAttribute('aria-busy', 'true');
    showToast('Regenerating with the local AI model. This can take a minute.');
    try { adoptReport(await api('POST', `/api/reports/${currentReport.id}/regenerate`)); showToast('Results regenerated'); }
    catch (error) { showToast(error.message, true); }
    finally { btn.disabled = false; btn.removeAttribute('aria-busy'); }
}

function renderInsightReview(report) {
    const reviewer = Boolean(report.canReview && !report.unsaved);
    // No executive attended: the lists are shown as generated, with nothing to review or publish.
    document.querySelector('#view-results .review-panel').hidden = report.reviewRequired === false;
    document.querySelectorAll('#view-results [data-reviewer]').forEach(button => { button.hidden = !reviewer; });
    document.getElementById('publish-insights').disabled = reviewer && !report.hasUnpublishedInsights;
    const status = document.getElementById('review-status');
    if (reviewer && report.hasUnpublishedInsights) {
        status.textContent = report.insightsPublished
            ? 'You are viewing unpublished changes. Attendees see the last published version.'
            : 'Draft. Attendees will see the decisions and action items after you publish.';
    } else if (report.insightsPublished) {
        status.textContent = 'Published by ' + report.insightsPublishedBy + ' · ' + formatWhen(report.insightsPublishedAt);
    } else {
        status.textContent = 'Waiting for an attending executive to publish.';
    }
    const attendees = document.getElementById('report-attendees');
    attendees.hidden = !report.attendees?.length;
    attendees.textContent = attendees.hidden ? '' : 'Attendees: ' + report.attendees.map(attendeeLabel).join(', ');
}

let activeReviewExcerpt = null;

function reviewedLabel(edit) {
    const label = el('span', 'reviewed-label', 'Edited');
    label.title = 'Edited by ' + edit.by + ' · ' + formatWhen(edit.at);
    return label;
}

function clearTranscriptReview() {
    if (!activeReviewExcerpt) return;
    const { mark, note } = activeReviewExcerpt;
    mark.replaceWith(document.createTextNode(mark.textContent));
    note.remove();
    activeReviewExcerpt = null;
}

function showTranscriptReview(reference) {
    const { lineId, quote, start } = reference.source;
    const card = document.querySelector('#transcript .transcript-card[data-line-id="' + lineId + '"]');
    const text = card?.querySelector('.transcript-text');
    const original = card?._line.text || '';
    if (!text || !Number.isInteger(start) || original.slice(start, start + quote.length) !== quote) {
        showToast('This transcript excerpt is no longer available.', true);
        return;
    }
    if (text.hidden) {
        showToast('Finish editing this transcript line first.', true);
        return;
    }

    stopAudio();
    const search = document.getElementById('transcript-search');
    if (search.value) {
        search.value = '';
        filterTranscript();
    } else {
        clearTranscriptReview();
    }
    const mark = el('mark', 'review-source-mark', quote);
    const note = el('p', 'review-source-status', 'Edited by ' + reference.by + ' · ' + formatWhen(reference.at));
    note.id = 'active-review-source-status';
    mark.tabIndex = -1;
    mark.setAttribute('aria-describedby', note.id);
    text.replaceChildren(original.slice(0, start), mark, original.slice(start + quote.length));
    text.after(note);
    activeReviewExcerpt = { mark, note };
    mark.focus({ preventScroll: true });
    mark.scrollIntoView({ behavior: reduceMotion ? 'auto' : 'smooth', block: 'center', inline: 'nearest' });
}

let editedInsightReport = null;

function addInsightField(kind, item, index) {
    const row = el('div', 'edit-row');
    if (Number.isInteger(index)) row.dataset.draftIndex = index;
    const field = (tag, title, value, key, maxLength) => {
        const input = el(tag, 'field');
        input.dataset.key = key;
        input.dir = 'auto';
        input.value = value || '';
        input.placeholder = title;
        input.setAttribute('aria-label', title);
        input.maxLength = maxLength;
        const label = el('label', 'insight-editor-field');
        label.append(el('span', '', title), input);
        row.append(label);
    };
    if (kind === 'decision') field('textarea', 'Decision', item, 'description', 2000);
    else {
        field('textarea', 'Action item', item?.description, 'description', 2000);
        field('input', 'Responsible person', item?.responsiblePerson, 'responsiblePerson', 200);
        field('input', 'Deadline', item?.deadline, 'deadline', 200);
        if (currentReport?.lines.some(line => line.id != null && line.text)) row.append(transcriptSourcePicker());
    }
    const remove = el('button', 'btn btn-quiet', 'Remove');
    remove.type = 'button';
    remove.setAttribute('aria-label', 'Remove ' + (kind === 'decision' ? 'decision' : 'action item'));
    remove.onclick = () => row.remove();
    row.append(remove);
    document.getElementById(kind + '-editor').append(row);
}

function transcriptSourcePicker() {
    const picker = el('details', 'review-source-picker');
    const lineSelect = el('select', 'field');
    lineSelect.setAttribute('aria-label', 'Transcript passage');
    lineSelect.dataset.sourceLine = '';
    lineSelect.append(new Option('Choose a transcript passage', ''), ...currentReport.lines
        .filter(line => line.id != null && line.text)
        .map(line => new Option((line.start == null ? '' : formatTime(line.start) + ' · ') + line.speaker, line.id)));
    const preview = el('p', 'source-excerpt-preview');
    preview.dir = 'auto';
    preview.hidden = true;
    const quote = el('input', 'field');
    quote.dataset.sourceQuote = '';
    quote.dir = 'auto';
    quote.maxLength = 240;
    quote.placeholder = 'Exact words to underline';
    quote.setAttribute('aria-label', 'Exact words to underline');
    lineSelect.onchange = () => {
        const line = currentReport.lines.find(line => String(line.id) === lineSelect.value);
        preview.hidden = !line;
        preview.textContent = line?.text || '';
        quote.value = '';
    };
    picker.append(el('summary', '', 'Link a transcript excerpt'), lineSelect, preview, quote);
    return picker;
}

function openInsightEditor() {
    if (!currentReport?.canReview) return;
    editedInsightReport = { id: currentReport.id, revision: currentReport.insightsRevision };
    document.getElementById('decision-editor').replaceChildren();
    document.getElementById('action-editor').replaceChildren();
    document.getElementById('insights-error').textContent = '';
    currentReport.decisions.forEach(value => addInsightField('decision', value));
    currentReport.actionItems.forEach((value, index) => addInsightField('action', value, index));
    document.getElementById('insights-dialog').showModal();
}

document.getElementById('insights-form').addEventListener('submit', async event => {
    event.preventDefault();
    const target = editedInsightReport;
    if (!target) return;
    const collection = id => [...document.querySelectorAll('#' + id + ' .edit-row')]
        .map(row => {
            const fields = Object.fromEntries([...row.querySelectorAll('[data-key]')]
                .map(input => [input.dataset.key, input.value.trim()]));
            if (!Object.values(fields).some(Boolean)) return null;
            const sourceLine = row.querySelector('[data-source-line]')?.value;
            const sourceQuote = row.querySelector('[data-source-quote]')?.value.trim();
            if (row.dataset.draftIndex !== undefined) fields.draftIndex = Number(row.dataset.draftIndex);
            if (sourceLine || sourceQuote) fields.source = { lineId: Number(sourceLine), quote: sourceQuote || '' };
            return fields;
        }).filter(Boolean);
    const button = document.getElementById('insights-save');
    button.disabled = true;
    try {
        const result = await api('PATCH', '/api/reports/' + target.id + '/insights', {
            revision: target.revision,
            decisions: collection('decision-editor').map(item => item.description),
            actionItems: collection('action-editor'),
        });
        if (currentReport?.id === target.id && currentView === 'results') adoptReport(result);
        document.getElementById('insights-dialog').close();
        showToast('Draft saved');
    } catch (error) {
        document.getElementById('insights-error').textContent = error.message;
    } finally { button.disabled = false; }
});

async function publishInsights() {
    const target = currentReport;
    if (!target?.canReview || !target.hasUnpublishedInsights) return;
    if (!confirm('Publish these decisions and action items to the meeting attendees?')) return;
    const button = document.getElementById('publish-insights');
    button.disabled = true;
    try {
        const report = await api('POST', '/api/reports/' + target.id + '/insights', { revision: target.insightsRevision });
        if (currentReport?.id === target.id && currentView === 'results') adoptReport(report);
        showToast('Insights published');
    } catch (error) {
        button.disabled = false;
        showToast(error.message, true);
    }
}

async function deleteMeeting() {
    if (!confirm('Delete this meeting and its transcript? This cannot be undone.')) return;
    try { await api('DELETE', `/api/reports/${currentReport.id}`); }
    catch (error) { showToast(error.message, true); return; }
    reportCache = reportCache.filter(r => r.id !== currentReport.id);
    currentReport = null;
    showToast('Meeting deleted');
    renderDashboard();
    switchView('history');
}

// PDF uses the browser's print dialog (save as PDF), which shapes Arabic correctly; DOCX and JSON come from the server.
function exportReport(format) {
    const r = currentReport;
    if (!r) return;
    if (format === 'pdf') {
        const previous = document.title;
        document.title = r.title || r.fileName;
        window.print();
        document.title = previous;
        return;
    }
    if (r.unsaved) { showToast('This report was not saved, so only PDF export is available.', true); return; }
    location.href = `/api/reports/${encodeURIComponent(r.id)}/export?format=${format}`;
}

function copyText(elementId) {
    const text = document.getElementById(elementId).innerText;
    const fallback = () => {
        // Embedded browsers (e.g. VS Code's) may refuse the async clipboard API; execCommand still works from a click.
        const box = document.createElement('textarea');
        box.value = text;
        box.style.cssText = 'position:fixed;opacity:0';
        document.body.appendChild(box);
        box.select();
        const ok = document.execCommand('copy');
        box.remove();
        showToast(ok ? 'Summary copied' : 'Copy failed. Select the text and copy it manually.', !ok);
    };
    if (!navigator.clipboard) return fallback();
    navigator.clipboard.writeText(text).then(() => showToast('Summary copied'), fallback);
}

// Transcript search: every typed word must appear in the line.
function filterTranscript() {
    clearTranscriptReview();
    const rawQuery = document.getElementById('transcript-search').value.toLowerCase().trim();
    const searchTerms = rawQuery.split(/\s+/).filter(t => t.length > 0);
    const cards = document.querySelectorAll('#transcript .transcript-card');
    let shown = 0;

    cards.forEach(card => {
        const badge = card.querySelector('.speaker-badge');
        const textEl = card.querySelector('.transcript-text');
        const originalSpeaker = badge.getAttribute('data-original-text');
        const originalText = textEl.getAttribute('data-original-text');
        const haystack = (originalSpeaker + ' ' + originalText).toLowerCase();
        const matches = searchTerms.every(term => haystack.includes(term));

        if (matches || searchTerms.length === 0) {
            card.style.display = '';
            shown++;
            if (searchTerms.length > 0) {
                badge.innerHTML = highlightText(originalSpeaker, searchTerms);
                textEl.innerHTML = highlightText(originalText, searchTerms);
            } else {
                badge.textContent = originalSpeaker;
                textEl.textContent = originalText;
            }
        } else {
            card.style.display = 'none';
        }
    });

    document.getElementById('no-matches').style.display = cards.length && shown === 0 ? 'block' : 'none';
}

function highlightText(text, terms) {
    if (!text) return '';
    // Escape HTML first so transcript text can never inject markup, then escape regex characters.
    const safe = escapeHtml(text);
    const escapedTerms = terms.map(t => escapeHtml(t).replace(/[-\/\\^$*+?.()|[\]{}]/g, '\\$&'));
    const regex = new RegExp(`(${escapedTerms.join('|')})`, 'gi');
    return safe.replace(regex, '<mark>$1</mark>');
}

// ---------------------------------------------------------------------------
// Toast (HUD)
// ---------------------------------------------------------------------------
let toastTimer;
function showToast(message, isError = false, withAction = false) {
    const toast = document.getElementById('toast');
    const old = toast.querySelector(':scope > svg, :scope > i');
    if (old) old.remove();
    const icon = document.createElement('i');
    icon.setAttribute('data-lucide', isError ? 'alert-circle' : 'check-circle-2');
    icon.className = isError ? 'err' : 'ok';
    toast.prepend(icon);
    document.getElementById('toast-msg').textContent = message;
    toast.classList.toggle('has-action', withAction);
    lucide.createIcons();

    clearTimeout(toastTimer);
    setToast(true);
    toastTimer = setTimeout(() => setToast(false), withAction ? 8000 : 3800);
}

function setToast(visible) {
    const toast = document.getElementById('toast');
    if (!hasGsap) { toast.style.transform = `translate(-50%, ${visible ? '0' : '-160%'})`; return; }
    gsap.to(toast, {
        xPercent: -50, x: 0, yPercent: visible ? 0 : -160, scale: visible ? 1 : 0.95,
        duration: animate ? (visible ? 0.55 : 0.35) : 0,
        ease: visible ? 'back.out(1.5)' : 'power2.in', overwrite: true
    });
}
if (hasGsap) gsap.set('#toast', { xPercent: -50, x: 0, y: 0, yPercent: -160 });

// Leaving the page would cancel a running analysis, so warn first.
// Recorded voice samples are lost on reload too.
window.addEventListener('beforeunload', (e) => {
    if (job || recorder || speakers.some(s => s.sample)) { e.preventDefault(); e.returnValue = ''; }
});

// ---------------------------------------------------------------------------
// Admin (only exists in the page for administrators; the server enforces it too)
// ---------------------------------------------------------------------------
async function api(method, path, body) {
    const res = await fetch(path, {
        method, headers: body ? { 'Content-Type': 'application/json' } : {}, body: body ? JSON.stringify(body) : undefined
    });
    let data = {};
    try { data = await res.json(); } catch { /* empty body */ }
    if (res.status === 401) { location.href = '/login'; throw new Error('Signed out.'); }
    if (!res.ok) throw new Error(data.error || 'Request failed.');
    return data;
}

function formatWhen(iso) {
    return iso ? new Date(iso).toLocaleString([], { dateStyle: 'medium', timeStyle: 'short' }) : 'Never';
}

function el(tag, className, text) {
    const node = document.createElement(tag);
    if (className) node.className = className;
    if (text !== undefined) node.textContent = text;
    return node;
}

function userRow(u, meId, executives) {
    const row = el('div', 'row admin-row');
    const main = el('div', 'user-main');
    const name = el('p', 'user-name', u.username);
    name.appendChild(el('span', 'pill', u.role));
    if (!u.isActive) name.appendChild(el('span', 'pill pill-off', 'Disabled'));
    if (u.locked) name.appendChild(el('span', 'pill pill-warn', 'Locked'));
    if (u.id === meId) name.appendChild(el('span', 'pill pill-off', 'You'));
    const team = u.roleId === 2 ? `Leads ${u.teamSize} ${u.teamSize === 1 ? 'person' : 'people'}`
        : u.roleId === 3 ? (u.executive ? `In ${u.executive}'s team` : 'Not in a team') : '';
    main.append(name, el('p', 'user-meta num', [
        u.email || 'No email', u.companyTitle || 'No company job title', team,
        u.voiceEnrolledAt ? 'Voice enrolled ' + formatWhen(u.voiceEnrolledAt) : 'Voice enrollment needed',
        `${u.meetings} meeting${u.meetings === 1 ? '' : 's'}`,
        u.lastLogin ? `Last sign-in ${formatWhen(u.lastLogin)}` : 'Never signed in'
    ].filter(Boolean).join(' · ')));

    const actions = el('div', 'user-actions');
    const act = (label, handler, danger) => {
        const b = el('button', `btn btn-quiet${danger ? ' btn-danger btn-danger-edge' : ''}`, label);
        b.type = 'button';
        b.setAttribute('aria-label', `${label} for ${u.username}`);
        b.onclick = handler;
        actions.appendChild(b);
    };
    if (u.roleId === 3) {
        actions.appendChild(el('span', 'assign-label', 'Team'));
        const pick = el('select', 'field assign');
        pick.setAttribute('aria-label', `Team for ${u.username}`);
        pick.append(new Option('No team', ''), ...executives.map(x => new Option(`${x.username}'s team`, x.id)));
        pick.value = u.executiveId || '';
        pick.onchange = () => adminAction(() => api('PATCH', `/api/admin/users/${u.id}`, { executiveId: pick.value ? Number(pick.value) : null }), 'Team updated');
        actions.appendChild(pick);
    }
    act(u.id === meId ? 'Change my password' : 'Reset password', () => openPasswordDialog(u, u.id === meId));
    act('Edit job title', () => {
        const companyTitle = prompt('Company job title', u.companyTitle || '');
        if (companyTitle !== null) {
            adminAction(() => api('PATCH', '/api/admin/users/' + u.id, { companyTitle }), 'Job title updated');
        }
    });
    act(u.voiceEnrolledAt ? 'Replace voice' : 'Enroll voice', () => openVoiceDialog(u));
    if (u.voiceEnrolledAt) act('Remove voice', () => {
        if (confirm('Remove this account’s voice enrollment?')) {
            adminAction(() => api('PATCH', '/api/admin/users/' + u.id, { removeVoice: true }), 'Voice enrollment removed');
        }
    });
    if (u.locked) act('Unlock account', () => adminAction(() => api('PATCH', `/api/admin/users/${u.id}`, { unlock: true }), 'Account unlocked'));
    if (u.id !== meId && u.roleId !== 1) {
        act(u.roleId === 2 ? 'Change to Normal User' : 'Promote to Executive',
            () => adminAction(() => api('PATCH', `/api/admin/users/${u.id}`, { roleId: u.roleId === 2 ? 3 : 2 }), 'Role updated'));
        act(u.isActive ? 'Disable account' : 'Enable account', () => adminAction(() => api('PATCH', `/api/admin/users/${u.id}`, { isActive: !u.isActive }), u.isActive ? 'User disabled' : 'User enabled'));
        act('Delete account', () => {
            if (confirm(`Delete ${u.username} and all of their meetings? This cannot be undone.`)) {
                adminAction(() => api('DELETE', `/api/admin/users/${u.id}`), 'User deleted');
            }
        }, true);
    }
    row.append(main, actions);
    return row;
}

async function adminAction(fn, doneMessage) {
    try { await fn(); showToast(doneMessage); } catch (error) { showToast(error.message, true); }
    renderAdmin();
}

function teamBlock(title, members) {
    const block = el('div', 'team-block');
    block.appendChild(el('h4', '', title));
    block.appendChild(el('p', 'team-members', members.length ? members.map(m => m.username).join(', ') : 'No members yet'));
    return block;
}

async function renderAdmin() {
    if (!document.getElementById('view-admin')) return;
    let data;
    try { data = await api('GET', '/api/admin/overview'); } catch (error) { showToast(error.message, true); return; }

    document.getElementById('adm-users').textContent = data.stats.users;
    document.getElementById('adm-executives').textContent = data.stats.executives;
    document.getElementById('adm-meetings').textContent = data.stats.meetings;
    document.getElementById('adm-hours').textContent = formatTotalTime(data.stats.hours * 3600);
    document.getElementById('adm-utterances').textContent = data.stats.utterances;
    document.getElementById('adm-db-version').textContent = data.database.version;
    document.getElementById('adm-db-size').textContent = data.database.size;

    const executives = data.users.filter(u => u.roleId === 2 && u.isActive);
    const normals = data.users.filter(u => u.roleId === 3);
    const teams = document.getElementById('admin-teams');
    teams.replaceChildren(
        ...executives.map(x => teamBlock(`${x.username}'s team`, normals.filter(u => u.executiveId === x.id))),
        ...(normals.some(u => !u.executiveId) ? [teamBlock('Not on a team', normals.filter(u => !u.executiveId))] : []));
    if (!executives.length) teams.prepend(el('div', 'insight-empty', 'Create an Executive account to start a team, then assign Normal Users to it below.'));

    document.getElementById('admin-users').replaceChildren(...data.users.map(u => userRow(u, data.me, executives)));

    const audit = document.getElementById('admin-audit');
    audit.replaceChildren(...(data.audit.length ? data.audit.map(a => {
        const row = el('div', 'audit-row');
        row.append(el('span', 'when num', formatWhen(a.at)), el('span', 'what', `${a.actor || 'System'}: ${a.action.replaceAll('_', ' ')}`), el('span', 'detail', a.detail));
        return row;
    }) : [el('div', 'empty', 'No activity yet.')]));
    lucide.createIcons();
}

const pwDialog = document.getElementById('pw-dialog');
let pwUser = null;
let pwIsSelf = false;
function openPasswordDialog(u, isSelf) {
    pwUser = u;
    pwIsSelf = isSelf;
    // Your own account reads "you"; someone else's tells the Admin to pass the password on.
    document.getElementById('pw-title').textContent = isSelf ? 'Change your password' : `Reset password for ${u.username}`;
    document.getElementById('pw-for').textContent = isSelf
        ? 'Choose a new password for your account. Use it the next time you sign in.'
        : `Choose a new password for ${u.username} and tell them privately. It works on their next sign-in.`;
    document.getElementById('pw-submit').textContent = isSelf ? 'Change password' : 'Reset password';
    document.getElementById('pw-input').value = '';
    pwDialog.showModal();
    document.getElementById('pw-input').focus();
}
if (pwDialog) {
    document.getElementById('pw-cancel').onclick = () => pwDialog.close();
    document.getElementById('pw-form').addEventListener('submit', () => {
        const password = document.getElementById('pw-input').value;
        adminAction(() => api('PATCH', `/api/admin/users/${pwUser.id}`, { password }), pwIsSelf ? 'Your password was changed' : 'Password reset');
    });
}

const addUserForm = document.getElementById('add-user-form');
if (addUserForm) {
    addUserForm.addEventListener('submit', async (e) => {
        e.preventDefault();
        const errorEl = document.getElementById('add-user-error');
        errorEl.textContent = '';
        try {
            const username = document.getElementById('new-username').value.trim();
            const created = await api('POST', '/api/admin/users', {
                username,
                email: document.getElementById('new-email').value,
                password: document.getElementById('new-password').value,
                companyTitle: document.getElementById('new-company-title').value,
                roleId: Number(document.getElementById('new-role').value),
            });
            addUserForm.reset();
            showToast('Account created');
            renderAdmin();
            openVoiceDialog({ id: created.id, username });
        } catch (error) { errorEl.textContent = error.message; }
    });
}

const voiceDialog = document.getElementById('voice-dialog');
const voiceStatus = document.getElementById('voice-status');
const voiceSave = document.getElementById('voice-save');
const voiceRecord = document.getElementById('voice-record');
const voiceUpload = document.getElementById('voice-upload');
const voicePreview = document.getElementById('voice-preview');
let voiceUser = null;
let voiceFile = null;
let voiceCapture = null;
let voicePreviewUrl = null;

function prepareVoice(file, status = '') {
    voicePreview.pause();
    if (voicePreviewUrl) URL.revokeObjectURL(voicePreviewUrl);
    voiceFile = file;
    voicePreviewUrl = file ? URL.createObjectURL(file) : null;
    if (voicePreviewUrl) voicePreview.src = voicePreviewUrl;
    else voicePreview.removeAttribute('src');
    voicePreview.hidden = !file;
    voiceSave.disabled = !file;
    voiceStatus.textContent = status;
}

function openVoiceDialog(user) {
    voiceUser = user;
    voiceUpload.value = '';
    voiceRecord.disabled = false;
    voiceRecord.textContent = 'Record voice';
    voiceUpload.disabled = false;
    document.getElementById('voice-title').textContent = 'Enroll voice for ' + user.username;
    prepareVoice(null);
    voiceDialog.showModal();
}

voiceUpload.onchange = async () => {
    const file = voiceUpload.files[0];
    voiceRecord.disabled = false;
    if (!file) { prepareVoice(null); return; }
    if (file.size > 25 * 1024 * 1024) {
        prepareVoice(null, 'Choose a voice sample no larger than 25 MB.');
        return;
    }
    if (/\.(wav|wave|mp3|flac|ogg|oga|opus|aif|aiff)$/i.test(file.name)) {
        prepareVoice(file, file.name);
        return;
    }
    const user = voiceUser;
    prepareVoice(null, 'Preparing ' + file.name + '…');
    voiceRecord.disabled = true;
    let context;
    try {
        context = new (window.AudioContext || window.webkitAudioContext)();
        const decoded = await context.decodeAudioData(await file.arrayBuffer());
        if (decoded.duration < 3 || decoded.duration > 60) throw new Error('Voice samples must be between 3 and 60 seconds.');
        const render = new OfflineAudioContext(1, Math.ceil(decoded.duration * ENROLL_RATE), ENROLL_RATE);
        const source = render.createBufferSource();
        source.buffer = decoded;
        source.connect(render.destination);
        source.start();
        const audio = await render.startRendering();
        if (voiceUser === user && voiceUpload.files[0] === file) {
            prepareVoice(new File([encodeWav(audio.getChannelData(0), ENROLL_RATE)], 'voice.wav', { type: 'audio/wav' }),
                file.name + ' · ' + decoded.duration.toFixed(1) + ' seconds');
        }
    } catch (error) {
        if (voiceUser === user && voiceUpload.files[0] === file) {
            prepareVoice(null, error.message.startsWith('Voice samples') ? error.message : 'This format could not be read. Try WAV or MP3.');
        }
    } finally {
        if (context) await context.close().catch(() => {});
        if (voiceUser === user && voiceUpload.files[0] === file) voiceRecord.disabled = false;
    }
};

voiceRecord.onclick = async () => {
    if (voiceCapture) { voiceCapture.capture.stop(); return; }
    const user = voiceUser;
    voiceRecord.disabled = true;
    let stream;
    try {
        stream = await navigator.mediaDevices.getUserMedia({ audio: { channelCount: 1, noiseSuppression: false } });
        if (!voiceDialog.open || voiceUser !== user) {
            stream.getTracks().forEach(track => track.stop());
            return;
        }
        const capture = createPcmCapture(stream);
        const recording = { capture, stream, timer: setTimeout(() => capture.stop(), ENROLL_SECONDS * 1000) };
        voiceCapture = recording;
        voiceUpload.disabled = true;
        voiceSave.disabled = true;
        voiceStatus.textContent = 'Recording…';
        voiceRecord.textContent = 'Stop recording';
        capture.onstop = () => {
            clearTimeout(recording.timer);
            stream.getTracks().forEach(track => track.stop());
            if (voiceCapture !== recording) return;
            voiceCapture = null;
            voiceUpload.disabled = false;
            voiceRecord.textContent = 'Record again';
            try {
                const wav = pcmToWav16k(capture.pcm, capture.sampleRate);
                if (wav.duration < 3) prepareVoice(null, 'Record at least three seconds.');
                else prepareVoice(new File([wav.blob], 'voice.wav', { type: 'audio/wav' }),
                    wav.duration.toFixed(1) + ' seconds recorded');
            } catch {
                prepareVoice(null, 'Could not process that sample. Try recording again or upload a file.');
            }
        };
    } catch {
        stream?.getTracks().forEach(track => track.stop());
        voiceStatus.textContent = 'The microphone is unavailable. You can upload a recording instead.';
    } finally {
        if (voiceUser === user) voiceRecord.disabled = false;
    }
};

voiceDialog.addEventListener('close', () => {
    voiceUser = null;
    const recording = voiceCapture;
    voiceCapture = null;
    recording?.capture.stop();
    prepareVoice(null);
});

document.getElementById('voice-form').addEventListener('submit', async event => {
    event.preventDefault();
    if (!voiceUser || !voiceFile || voiceCapture) return;
    const user = voiceUser;
    const body = new FormData();
    body.append('voice', voiceFile);
    voiceSave.disabled = voiceRecord.disabled = voiceUpload.disabled = true;
    voiceStatus.textContent = 'Enrolling voice…';
    try {
        const response = await fetch('/api/admin/users/' + user.id + '/voice', { method: 'POST', body });
        const result = await response.json();
        if (!response.ok) throw new Error(result.error || 'Voice enrollment failed.');
        if (voiceUser === user) voiceDialog.close();
        showToast('Voice enrolled');
        renderAdmin();
    } catch (error) {
        if (voiceUser === user) voiceStatus.textContent = error.message;
    } finally {
        if (voiceUser === user) voiceSave.disabled = voiceRecord.disabled = voiceUpload.disabled = false;
    }
});

// ---------------------------------------------------------------------------
// Ask (meeting chat): this meeting, or all meetings the user may read
// ---------------------------------------------------------------------------
const chatPanel = document.getElementById('chat');   // absent for Admins
const chatLog = document.getElementById('chat-log');
const chatInput = document.getElementById('chat-input');
const chatThreads = { meeting: { reportId: null, turns: [] }, all: { turns: [] } };
let chatScope = 'meeting';
let chatBusy = false;

const CHAT_EXAMPLES = {
    meeting: ['What was decided?', 'Who is responsible for what, and by when?', 'Did anyone disagree?'],
    all: ['What did we decide about the budget?', 'Which action items are still open?', 'When did we last discuss hiring?']
};

function meetingScopeAvailable() {
    return currentView === 'results' && currentReport && !currentReport.unsaved;
}

function syncChatScope() {
    if (!chatPanel) return;
    const canMeeting = meetingScopeAvailable();
    const meetingBtn = chatPanel.querySelector('[data-scope=meeting]');
    meetingBtn.disabled = !canMeeting;
    meetingBtn.title = canMeeting ? '' : 'Open a saved meeting report to ask about it';
    if (!canMeeting && chatScope === 'meeting') chatScope = 'all';
    // A different report starts a fresh "this meeting" conversation.
    if (canMeeting && chatThreads.meeting.reportId !== currentReport.id) {
        chatThreads.meeting = { reportId: currentReport.id, turns: [] };
    }
    chatPanel.querySelectorAll('.chat-scope button').forEach(b => b.setAttribute('aria-pressed', String(b.dataset.scope === chatScope)));
    if (!chatPanel.hidden) renderChat();
}

function setChatScope(scope) {
    if (scope === 'meeting' && !meetingScopeAvailable()) return;
    chatScope = scope;
    syncChatScope();
    chatInput.focus();
}

function openChat() {
    hideBubble();
    chatScope = meetingScopeAvailable() ? 'meeting' : 'all';
    chatPanel.hidden = false;
    document.getElementById('ask-fab').hidden = true;
    document.getElementById('ask-fab').setAttribute('aria-expanded', 'true');
    syncChatScope();
    renderChat();
    if (animate) gsap.from(chatPanel, { autoAlpha: 0, y: 12, duration: 0.25, ease: 'power2.out', clearProps: 'transform,visibility' });
    chatInput.focus();
}

function closeChat() {
    chatPanel.hidden = true;
    const fab = document.getElementById('ask-fab');
    fab.hidden = false;
    fab.setAttribute('aria-expanded', 'false');
    fab.focus();
}

// The answer as text with each [n] turned into a button that jumps to that source.
function answerNodes(text, citations) {
    const byN = new Map(citations.map(c => [c.n, c]));
    return text.split(/\n{2,}/).filter(p => p.trim()).map(paragraph => {
        const p = el('p');
        p.dir = 'auto';
        let last = 0;
        for (const match of paragraph.matchAll(/\[(\d+(?:\s*[,،]\s*\d+)*)\]/g)) {
            p.append(paragraph.slice(last, match.index));
            match[1].split(/\s*[,،]\s*/).map(Number).forEach(n => {
                const c = byN.get(n);
                if (c) p.append(citeButton(c));
            });
            last = match.index + match[0].length;
        }
        p.append(paragraph.slice(last));
        return p;
    });
}

function citeButton(c) {
    const b = el('button', 'cite num', String(c.n));
    b.type = 'button';
    b.setAttribute('aria-label', `Source ${c.n}: ${c.lineId ? `${formatSpeakerName(c.speaker).name} at ${formatTime(c.start || 0)}` : c.title}`);
    b.onclick = () => goToSource(c);
    return b;
}

function sourceRow(c, showTitle) {
    const row = el('button', 'source');
    row.type = 'button';
    const text = el('span', 'source-text');
    text.dir = 'auto';
    const who = c.lineId ? `${formatSpeakerName(c.speaker).name} ${formatTime(c.start || 0)}` : '';
    if (showTitle) text.append(el('b', '', c.title), ' ');
    if (who) text.append(el('b', '', who), ' ');
    text.append(c.text || '');
    row.append(el('span', 'cite num', String(c.n)), text);
    row.onclick = () => goToSource(c);
    return row;
}

async function goToSource(c) {
    if (!(currentView === 'results' && currentReport && String(currentReport.id) === String(c.meetingId))) {
        await openReport(c.meetingId, true);
    }
    if (window.matchMedia('(max-width: 760px)').matches) closeChat();
    if (c.lineId == null) {
        document.getElementById('summary').scrollIntoView({ behavior: reduceMotion ? 'auto' : 'smooth', block: 'center' });
        return;
    }
    const card = document.querySelector(`#transcript .transcript-card[data-line-id="${CSS.escape(String(c.lineId))}"]`);
    if (!card) { showToast('That line was changed or removed since the answer.', true); return; }
    card.scrollIntoView({ behavior: reduceMotion ? 'auto' : 'smooth', block: 'center' });
    card.classList.remove('is-cited');
    void card.offsetWidth; // restart the highlight animation
    card.classList.add('is-cited');
    if (audioEl.getAttribute('src') && hasTimes(card._line)) playRange(Number(card._line.start), Number(card._line.end));
}

function renderChat() {
    const thread = chatThreads[chatScope];
    if (!thread.turns.length) {
        const empty = el('div', 'chat-empty');
        empty.append(el('p', '', chatScope === 'meeting'
            ? 'Ask anything about this meeting. Answers point to the exact lines.'
            : 'Ask across every meeting you can open. Answers point to the meeting and line.'));
        const list = el('ul');
        CHAT_EXAMPLES[chatScope].forEach(q => {
            const b = el('button', '', q);
            b.type = 'button';
            b.onclick = () => { chatInput.value = q; sendChat(); };
            const li = el('li');
            li.append(b);
            list.append(li);
        });
        empty.append(list);
        chatLog.replaceChildren(empty);
        return;
    }
    chatLog.replaceChildren(...thread.turns.flatMap(turn => {
        const q = el('div', 'msg-q', turn.question);
        q.dir = 'auto';
        let a;
        if (turn.pending) {
            a = el('div', 'msg-wait');
            a.innerHTML = '<i data-lucide="loader-circle" class="spin"></i>';
            a.append(chatScope === 'all' ? 'Searching your meetings' : 'Reading the transcript');
        } else if (turn.error) {
            a = el('div', 'msg-a is-error', turn.error);
        } else {
            a = el('div', 'msg-a arabic');
            a.append(...answerNodes(turn.answer, turn.citations));
            if (turn.citations.length) {
                const sources = el('div', 'sources');
                sources.append(...turn.citations.map(c => sourceRow(c, chatScope === 'all')));
                a.append(sources);
            }
        }
        return [q, a];
    }));
    lucide.createIcons();
    chatLog.scrollTop = chatLog.scrollHeight;
}

async function sendChat(event) {
    event?.preventDefault();
    const question = chatInput.value.trim();
    if (!question || chatBusy) return;
    const scope = chatScope;
    const thread = chatThreads[scope];
    const history = thread.turns.filter(t => t.answer).flatMap(t => [
        { role: 'user', content: t.question }, { role: 'assistant', content: t.answer }]);
    const turn = { question, pending: true };
    thread.turns.push(turn);
    chatInput.value = '';
    chatBusy = true;
    document.getElementById('chat-send').disabled = true;
    renderChat();
    try {
        const path = scope === 'meeting' ? `/api/reports/${encodeURIComponent(thread.reportId)}/chat` : '/api/chat';
        const data = await api('POST', path, { question, history });
        Object.assign(turn, { answer: data.answer, citations: data.citations || [] });
    } catch (error) {
        turn.error = error.message || 'The question could not be answered.';
    } finally {
        turn.pending = false;
        chatBusy = false;
        document.getElementById('chat-send').disabled = false;
        if (chatScope === scope && chatThreads[scope] === thread) renderChat();
    }
}

if (chatPanel) {
    chatInput.addEventListener('keydown', e => {
        if (e.key === 'Enter' && !e.shiftKey && !e.isComposing) sendChat(e);
    });
    chatInput.addEventListener('input', () => {
        chatInput.style.height = 'auto';
        chatInput.style.height = `${chatInput.scrollHeight}px`;
    });
    chatPanel.addEventListener('keydown', e => { if (e.key === 'Escape') closeChat(); });
}

// ---------------------------------------------------------------------------
// People: knowledge graph of people, meetings, tasks and decisions
// ---------------------------------------------------------------------------
const SVG_NS = 'http://www.w3.org/2000/svg';
const graphSvg = document.getElementById('graph-svg');
let graphData = { nodes: [], edges: [] };
let graphKinds = new Set(['task']);
let graphSelected = null;
let graphView = { x: 0, y: 0, w: 1000, h: 700 };

function make(tag, props = {}, ...children) {
    const node = document.createElement(tag);
    Object.assign(node, props);
    node.append(...children.filter(c => c != null));
    return node;
}

async function renderGraph() {
    if (!graphSvg) return;
    try {
        const res = await fetch('/api/graph');
        if (!res.ok) throw new Error();
        graphData = await res.json();
    } catch { showToast('Could not load the graph.', true); return; }
    if (graphSelected && !graphData.nodes.some(n => n.id === graphSelected)) graphSelected = null;
    drawGraph();
}

function toggleGraphKind(kind) {
    graphKinds.has(kind) ? graphKinds.delete(kind) : graphKinds.add(kind);
    document.querySelectorAll('.graph-filter button').forEach(b => b.setAttribute('aria-pressed', String(graphKinds.has(b.dataset.kind))));
    drawGraph();
}

function visibleGraph() {
    const nodes = graphData.nodes.filter(n => n.type === 'person' || n.type === 'meeting' || graphKinds.has(n.type));
    const ids = new Set(nodes.map(n => n.id));
    return { nodes, edges: graphData.edges.filter(e => ids.has(e.source) && ids.has(e.target)) };
}

// shortcut: plain O(n²) force layout, run once per draw; fine for a few hundred nodes, use a quadtree beyond that.
function layoutGraph(nodes, edges) {
    const pos = new Map(nodes.map((n, i) => {
        const a = (i / Math.max(nodes.length, 1)) * Math.PI * 2;
        const r = n.type === 'person' ? 120 : n.type === 'meeting' ? 240 : 360;
        return [n.id, { x: Math.cos(a) * r, y: Math.sin(a) * r, vx: 0, vy: 0 }];
    }));
    const list = [...pos.values()];
    for (let step = 0; step < 300; step++) {
        const heat = 1 - step / 300;
        for (let i = 0; i < list.length; i++) {
            for (let j = i + 1; j < list.length; j++) {
                const a = list[i], b = list[j];
                let dx = a.x - b.x, dy = a.y - b.y;
                const d2 = Math.max(dx * dx + dy * dy, 25);
                const f = 2400 / d2;
                dx *= f / Math.sqrt(d2); dy *= f / Math.sqrt(d2);
                a.vx += dx; a.vy += dy; b.vx -= dx; b.vy -= dy;
            }
        }
        for (const e of edges) {
            const a = pos.get(e.source), b = pos.get(e.target);
            const dx = b.x - a.x, dy = b.y - a.y;
            const d = Math.sqrt(dx * dx + dy * dy) || 1;
            const f = (d - 90) * 0.02;
            a.vx += dx / d * f; a.vy += dy / d * f; b.vx -= dx / d * f; b.vy -= dy / d * f;
        }
        for (const p of list) {
            p.vx -= p.x * 0.004; p.vy -= p.y * 0.004;  // gentle pull to the centre keeps islands close
            p.x += Math.max(-20, Math.min(20, p.vx)) * heat;
            p.y += Math.max(-20, Math.min(20, p.vy)) * heat;
            p.vx *= 0.5; p.vy *= 0.5;
        }
    }
    return pos;
}

function shortLabel(text, max) {
    return text.length > max ? `${text.slice(0, max - 1)}…` : text;
}

function drawGraph() {
    const { nodes, edges } = visibleGraph();
    graphSvg.replaceChildren();
    document.getElementById('graph-empty').hidden = nodes.some(n => n.type === 'person');
    const pos = layoutGraph(nodes, edges);
    if (nodes.length) {
        const xs = [...pos.values()].map(p => p.x), ys = [...pos.values()].map(p => p.y);
        const pad = 80;
        graphView = { x: Math.min(...xs) - pad, y: Math.min(...ys) - pad, w: Math.max(...xs) - Math.min(...xs) + pad * 2, h: Math.max(...ys) - Math.min(...ys) + pad * 2 };
    }
    applyGraphView();

    const edgeLayer = document.createElementNS(SVG_NS, 'g');
    const nodeLayer = document.createElementNS(SVG_NS, 'g');
    for (const e of edges) {
        const a = pos.get(e.source), b = pos.get(e.target);
        const line = document.createElementNS(SVG_NS, 'line');
        line.setAttribute('class', 'g-edge');
        line.setAttribute('x1', a.x); line.setAttribute('y1', a.y);
        line.setAttribute('x2', b.x); line.setAttribute('y2', b.y);
        line.dataset.source = e.source; line.dataset.target = e.target;
        edgeLayer.append(line);
    }
    const radius = { person: 14, meeting: 10, task: 7, decision: 7 };
    for (const n of nodes) {
        const p = pos.get(n.id);
        const g = document.createElementNS(SVG_NS, 'g');
        g.setAttribute('class', `g-node ${n.type}`);
        g.setAttribute('transform', `translate(${p.x} ${p.y})`);
        g.setAttribute('tabindex', '0');
        g.setAttribute('role', 'button');
        g.setAttribute('aria-label', `${n.type}: ${n.label}`);
        g.dataset.id = n.id;
        const circle = document.createElementNS(SVG_NS, 'circle');
        circle.setAttribute('r', radius[n.type]);
        const text = document.createElementNS(SVG_NS, 'text');
        text.setAttribute('y', radius[n.type] + 14);
        text.setAttribute('text-anchor', 'middle');
        text.textContent = shortLabel(n.label, n.type === 'person' ? 24 : 28);
        g.append(circle, text);
        g.addEventListener('click', () => selectGraphNode(n.id));
        g.addEventListener('keydown', e => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); selectGraphNode(n.id); } });
        nodeLayer.append(g);
    }
    graphSvg.append(edgeLayer, nodeLayer);
    highlightGraph();
    renderGraphSide();
}

function applyGraphView() {
    graphSvg.setAttribute('viewBox', `${graphView.x} ${graphView.y} ${graphView.w} ${graphView.h}`);
}

function neighbours(id) {
    const ids = new Set([id]);
    for (const e of graphData.edges) {
        if (e.source === id) ids.add(e.target);
        if (e.target === id) ids.add(e.source);
    }
    return ids;
}

function highlightGraph() {
    const lit = graphSelected ? neighbours(graphSelected) : null;
    graphSvg.classList.toggle('has-focus', !!lit);
    graphSvg.querySelectorAll('.g-node').forEach(g => {
        g.classList.toggle('is-lit', !!lit && lit.has(g.dataset.id));
        g.classList.toggle('is-selected', g.dataset.id === graphSelected);
    });
    graphSvg.querySelectorAll('.g-edge').forEach(l => {
        l.classList.toggle('is-lit', !!lit && (l.dataset.source === graphSelected || l.dataset.target === graphSelected));
    });
}

function selectGraphNode(id) {
    graphSelected = graphSelected === id ? null : id;
    highlightGraph();
    renderGraphSide();
}

function linked(id, type) {
    const ids = neighbours(id);
    ids.delete(id);
    return graphData.nodes.filter(n => ids.has(n.id) && n.type === type);
}

function nodeList(title, items, describe = n => n.label) {
    if (!items.length) return null;
    return make('div', {}, make('h4', { textContent: title }),
        make('ul', {}, ...items.map(n => make('li', {}, make('button', { type: 'button', textContent: describe(n), onclick: () => selectGraphNode(n.id) })))));
}

function taskText(t) {
    return [`⁨${t.label}⁩`, t.owner && `(⁨${t.owner}⁩)`, t.deadline && `· ${t.deadline}`].filter(Boolean).join(' ');
}

function renderGraphSide() {
    const side = document.getElementById('graph-side');
    const node = graphData.nodes.find(n => n.id === graphSelected);
    if (!node) {
        const people = graphData.nodes.filter(n => n.type === 'person').sort((a, b) => b.meetings - a.meetings);
        const meetings = graphData.nodes.filter(n => n.type === 'meeting').length;
        const tasks = graphData.nodes.filter(n => n.type === 'task').length;
        side.replaceChildren(
            make('p', { className: 'muted', textContent: `${people.length} people · ${meetings} meetings · ${tasks} tasks. Select anyone to see their meetings and tasks.` }),
            // ⁨…⁩ isolates an Arabic name so the counts after it keep their order.
            nodeList('People', people, p => `⁨${p.label}⁩ ·${p.meetings} meeting${p.meetings === 1 ? '' : 's'}${p.tasks ? ` · ${p.tasks} task${p.tasks === 1 ? '' : 's'}` : ''}`),
        );
        return;
    }
    const back = make('button', { type: 'button', className: 'btn btn-quiet', textContent: 'All people', onclick: () => selectGraphNode(node.id) });
    const parts = [make('div', { className: 'row' }, back)];

    if (node.type === 'person') {
        parts.push(make('h3', { textContent: node.label }));
        parts.push(nodeList('Meetings', linked(node.id, 'meeting')));
        parts.push(nodeList('Tasks', graphData.nodes.filter(n => n.type === 'task' && linked(n.id, 'person').some(p => p.id === node.id)), taskText));
        if (node.mine) parts.push(...personTools(node));
    } else if (node.type === 'meeting') {
        parts.push(make('h3', { textContent: node.label }));
        parts.push(make('p', { className: 'muted', textContent: new Date(node.date).toLocaleDateString() }));
        parts.push(make('div', {}, make('button', { type: 'button', className: 'btn', textContent: 'Open report', onclick: () => openReport(node.meetingId, true) })));
        parts.push(nodeList('People', linked(node.id, 'person')));
        parts.push(nodeList('Decisions', linked(node.id, 'decision')));
        parts.push(nodeList('Tasks', linked(node.id, 'task'), taskText));
    } else {
        parts.push(make('h4', { textContent: node.type === 'task' ? 'Task' : 'Decision' }));
        parts.push(make('h3', { textContent: node.label }));
        if (node.type === 'task') {
            const who = linked(node.id, 'person');
            parts.push(make('p', { className: 'muted', textContent: `Owner: ${node.owner || 'not named'}${node.deadline ? ` · Due: ${node.deadline}` : ''}` }));
            parts.push(nodeList('Assigned to', who));
        }
        parts.push(nodeList('From meeting', linked(node.id, 'meeting')));
    }
    side.replaceChildren(...parts.filter(Boolean));
}

function personTools(node) {
    const name = make('input', { className: 'field', value: node.label, maxLength: 80, ariaLabel: 'Name' });
    const others = graphData.nodes.filter(n => n.type === 'person' && n.mine && n.id !== node.id);
    const rename = make('div', {}, make('h4', { textContent: 'Name' }),
        make('div', { className: 'row' }, name, make('button', { type: 'button', className: 'btn btn-quiet', textContent: 'Save', onclick: () => personAction(`/api/people/${node.personId}`, 'PATCH', { name: name.value }, 'Name saved') })));
    if (!others.length) return [rename];
    const pick = make('select', { className: 'field', ariaLabel: 'Same person as' },
        ...others.map(o => make('option', { value: o.personId, textContent: o.label })));
    const merge = make('div', {}, make('h4', { textContent: 'Same person as' }),
        make('div', { className: 'row' }, pick, make('button', { type: 'button', className: 'btn btn-quiet', textContent: 'Merge', onclick: () => {
            if (!confirm(`Merge ${node.label} into ${pick.selectedOptions[0].textContent}? Their meetings and tasks move over.`)) return;
            graphSelected = `p${pick.value}`;
            personAction(`/api/people/${node.personId}/merge`, 'POST', { into: pick.value }, 'Merged');
        } })),
        make('p', { className: 'muted', textContent: 'Use this when one person shows up twice, for example with two spellings of their name.' }));
    return [rename, merge];
}

async function personAction(url, method, body, done) {
    try {
        const res = await fetch(url, { method, headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
        const data = await res.json().catch(() => ({}));
        if (!res.ok) throw new Error(data.error || 'Something went wrong.');
    } catch (err) { showToast(err.message, true); return; }
    showToast(done);
    renderGraph();
}

if (graphSvg) {
    // Drag to pan, wheel or pinch to zoom.
    let drag = null;
    graphSvg.addEventListener('pointerdown', e => {
        if (e.target.closest('.g-node')) return;
        drag = { x: e.clientX, y: e.clientY, view: { ...graphView } };
        graphSvg.setPointerCapture(e.pointerId);
        graphSvg.classList.add('is-panning');
    });
    graphSvg.addEventListener('pointermove', e => {
        if (!drag) return;
        const scale = Math.max(graphView.w / graphSvg.clientWidth, graphView.h / graphSvg.clientHeight);
        graphView.x = drag.view.x - (e.clientX - drag.x) * scale;
        graphView.y = drag.view.y - (e.clientY - drag.y) * scale;
        applyGraphView();
    });
    const endDrag = () => { drag = null; graphSvg.classList.remove('is-panning'); };
    graphSvg.addEventListener('pointerup', endDrag);
    graphSvg.addEventListener('pointercancel', endDrag);
    graphSvg.addEventListener('wheel', e => {
        e.preventDefault();
        const box = graphSvg.getBoundingClientRect();
        const k = Math.exp(e.deltaY * 0.0015);
        const fx = (e.clientX - box.left) / box.width, fy = (e.clientY - box.top) / box.height;
        graphView.x += graphView.w * fx * (1 - k); graphView.y += graphView.h * fy * (1 - k);
        graphView.w *= k; graphView.h *= k;
        applyGraphView();
    }, { passive: false });
}

// ---------------------------------------------------------------------------
// First paint: one orchestrated entrance
// ---------------------------------------------------------------------------
if (speakerList) renderAttendees();
renderDashboard();
refreshReports();
if (IS_ADMIN) switchView('admin'); // Admins land on account management, not on meetings
window.addEventListener('load', () => {
    moveNavIndicator(document.querySelector('.nav-btn.is-active'), true);
});

// ---------------------------------------------------------------------------
// Quick search (Ctrl/Cmd+K): jump to a page or a meeting
// ---------------------------------------------------------------------------
const paletteEl = document.getElementById('palette');
let paletteItems = [];
let paletteIndex = 0;

function paletteSources() {
    const pages = IS_ADMIN
        ? [['Admin', 'admin'], ['Settings', 'settings']]
        : [['Dashboard', 'dashboard'], ['New analysis', 'analyze'], [IS_EXEC ? 'History and team' : 'History', 'history'], ['Settings', 'settings']];
    const items = pages.map(([label, view]) => ({ label, hint: 'Page', run: () => switchView(view) }));
    if (!IS_ADMIN) {
        loadReports().forEach(r => items.push({
            label: r.title || r.fileName,
            hint: r.mine === false ? r.owner : 'Meeting',
            find: `${r.title} ${r.fileName} ${r.summary} ${(r.speakerNames || []).join(' ')}`.toLowerCase(),
            run: () => openReport(r.id, true)
        }));
    }
    return items;
}

function renderPalette() {
    const query = document.getElementById('palette-input').value.toLowerCase().trim();
    // Best match first: label starts with the query, then a word in the label does, then anything else.
    const rank = i => {
        const label = i.label.toLowerCase();
        return label.startsWith(query) ? 0 : label.includes(` ${query}`) ? 1 : label.includes(query) ? 2 : 3;
    };
    paletteItems = paletteSources()
        .filter(i => query.split(/\s+/).every(t => `${i.label} ${i.find || ''}`.toLowerCase().includes(t)))
        .map((item, order) => ({ item, order, score: query ? rank(item) : 0 }))
        .sort((a, b) => a.score - b.score || a.order - b.order)
        .map(x => x.item)
        .slice(0, 8);
    paletteIndex = 0;
    const list = document.getElementById('palette-list');
    list.replaceChildren(...(paletteItems.length ? paletteItems.map((item, i) => {
        const li = el('li', '', item.label);
        li.setAttribute('role', 'option');
        li.setAttribute('aria-selected', String(i === 0));
        li.append(el('small', '', item.hint));
        li.onclick = () => runPalette(item);
        return li;
    }) : [el('li', 'palette-empty', 'Nothing found')]));
}

function runPalette(item) {
    paletteEl.close();
    item.run();
}

function openPalette() {
    document.getElementById('palette-input').value = '';
    renderPalette();
    paletteEl.showModal();
    document.getElementById('palette-input').focus();
}

if (paletteEl) {
    document.getElementById('palette-key').textContent = /Mac|iPhone|iPad/.test(navigator.platform) ? '\u2318K' : 'Ctrl K';
    document.getElementById('palette-input').addEventListener('input', renderPalette);
    paletteEl.addEventListener('click', e => { if (e.target === paletteEl) paletteEl.close(); });
    paletteEl.addEventListener('keydown', e => {
        if (!['ArrowDown', 'ArrowUp', 'Enter'].includes(e.key)) return;
        e.preventDefault();
        if (e.key === 'Enter') { if (paletteItems[paletteIndex]) runPalette(paletteItems[paletteIndex]); return; }
        paletteIndex = (paletteIndex + (e.key === 'ArrowDown' ? 1 : -1) + paletteItems.length) % Math.max(1, paletteItems.length);
        [...document.querySelectorAll('#palette-list li')].forEach((li, i) => li.setAttribute('aria-selected', String(i === paletteIndex)));
    });
    document.addEventListener('keydown', e => {
        if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === 'k') {
            e.preventDefault();
            if (paletteEl.open) paletteEl.close(); else openPalette();
        }
    });
}

// Turn the History filter dropdowns into segmented controls (the select stays as the source of truth).
document.querySelectorAll('select.seg-source').forEach(select => {
    const group = el('div', 'seg');
    group.setAttribute('role', 'group');
    group.setAttribute('aria-label', select.getAttribute('aria-label') || '');
    const buttons = [...select.options].map(option => {
        const button = el('button', '', option.text);
        button.type = 'button';
        button.onclick = () => {
            select.value = option.value;
            select.dispatchEvent(new Event('change'));
            sync();
        };
        group.appendChild(button);
        return [button, option];
    });
    const sync = () => buttons.forEach(([button, option]) => button.setAttribute('aria-pressed', String(option.value === select.value)));
    select.after(group);
    sync();
});
