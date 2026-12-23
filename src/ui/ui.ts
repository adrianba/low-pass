import type { Run } from '../game/run';
import { difficulty, MAX_MISSES } from '../config/game';
import type { Quality } from '../config/game';
import { contactAccuracy } from '../simulation/ballistics';
import type { Vec3 } from '../simulation/math';
import type { Settings, Score } from '../storage/records';
import type { FinalePhase } from '../game/missile';
import { isTerrainTheme, TERRAIN_THEMES } from '../config/terrain';
import { speedOf } from '../simulation/flight-track';
import { bindPress } from '../input/press';

const landscapes = {
  'green-valley': '<path fill="#759e89" d="M0 33 35 9 56 23 92 4 120 29V44H0Z"/><path fill="#345f56" d="M0 18 48 35 75 30 120 15V44H0Z"/><path fill="#b2cd79" d="M0 30Q32 28 86 44H0Z"/>',
  desert: '<path fill="#cf8153" d="M0 30Q39 2 70 24T120 22V44H0Z"/><path fill="#ffcb7b" d="M0 18Q26 17 62 34L120 17V44H0Z"/><path fill="#a64e37" d="M0 43Q60 17 120 36V44H0Z"/>',
  'river-canyon': '<path fill="#48716d" d="M0 4H26L41 27 58 37 83 18 88 8H120V44H0Z"/><path fill="#213f43" d="M0 14H20L28 34 70 44 93 25 98 18H120V44H0Z"/><path fill="#83e3df" d="M58 35Q80 38 69 44H42Q71 39 58 35"/>',
};

export type Screen = 'loading' | 'menu' | 'playing' | 'ending' | 'paused' | 'over' | 'error';
export interface Actions {
  start(daily: boolean): void; pause(): void; resume(): void; menu(): void; release(): void;
  settings(settings: Settings): boolean;
  multiplayer?(): void;
}

export class UI {
  readonly app: HTMLElement;
  private settings: Settings;
  private screen: Screen = 'loading';
  private panel: HTMLElement;
  private notification: HTMLElement;
  private scoreList: HTMLElement;

  constructor(settings: Settings, actions: Actions) {
    this.settings = settings;
    const app = document.querySelector<HTMLElement>('#app');
    if (!app) throw new Error('Missing application root.');
    this.app = app;
    app.innerHTML = `
      <header class="masthead"><a class="wordmark" href="./" aria-label="Low Pass home"><span class="wing-icon">///</span> LOW PASS<span class="edition">FLIGHT LAB / 01</span></a>
        <div class="session-label"><span class="live-dot"></span> <span id="session-name">SOLO TRAINING RANGE</span></div>
      </header>
      <aside id="aircraft-tag" aria-hidden="true">KESTREL <b>F/B-01</b> <span id="best-flight"></span></aside>
      <main id="panel" class="panel">
        <div class="eyebrow">KESTREL / PRECISION FLIGHT</div>
        <h1 id="title">Loading the<br><em>flight line.</em></h1>
        <p id="description" class="description">Preparing aircraft and terrain.</p>
        <div id="courses" role="group" aria-label="Preview terrain" hidden>${Object.entries(TERRAIN_THEMES).map(([id, theme]) => `
          <button data-course="${id}"><svg aria-hidden="true" viewBox="0 0 120 44"><circle cx="74" cy="14" r="9" fill="#fff2bf"/>${landscapes[id as keyof typeof landscapes]}</svg>${theme.label}</button>`).join('')}</div>
        <div id="start-actions" class="actions" hidden><button id="start" class="primary">BEGIN FLIGHT <span>↗</span></button></div>
        <button id="daily" hidden>DAILY FLIGHT <span>Same route all day / Hit 3 in a row</span></button>
        <div id="pause-actions" class="actions" hidden><button id="resume" class="primary">RESUME FLIGHT</button><button id="quit" class="secondary">END RUN</button></div>
        <div id="retry-actions" class="actions" hidden><button id="retry" class="primary">RELOAD GAME</button></div>
        <div id="instructions" class="instructions" hidden>
          <p><kbd>SPACE</kbd> Release bomb &nbsp; <kbd>A</kbd> Impact assist &nbsp; <kbd>ESC</kbd> Pause</p>
          <p class="touch-instructions">Touch: use RELEASE, IMPACT ASSIST and PAUSE during flight.</p>
        </div>
        <details id="settings"><summary>FLIGHT SETTINGS <span>+</span></summary>
          <div class="settings-body">
            <label>Terrain <select id="terrain" aria-describedby="terrain-note">${Object.entries(TERRAIN_THEMES).map(([id, theme]) => `<option value="${id}">${theme.label}</option>`).join('')}</select></label>
            <p id="terrain-note">Preview your terrain here. Fixed for each flight; River Canyon is harder.</p>
            <label>Graphics quality <select id="quality"><option value="low">Low</option><option value="medium">Medium</option><option value="high">High</option></select></label>
            <label>Predicted impact marker <input id="assist" type="checkbox"></label>
            <label>Mute sound <input id="mute" type="checkbox"></label>
            <label>Volume <input id="volume" aria-label="Volume" type="range" min="0" max="100"></label>
            <p>Assisted runs are marked in your local flight records.</p>
          </div>
        </details>
        <details id="records"><summary>LOCAL FLIGHT RECORDS <span>+</span></summary><ol id="score-list"></ol><p class="fine-print">Stored in this browser profile only. Clearing site data removes your records.</p></details>
        <details id="credits"><summary>AIRCRAFT & ASSET CREDITS <span>+</span></summary>
          <p class="fine-print">Kestrel aircraft, tank, radar station, SAM launcher, missiles, scenery, procedural sand, river water/splashes, and synthesized audio: original Low Pass assets.<br>
          Ground037 and Rock030: ambientCG, CC0 1.0. Babylon.js: Apache-2.0.<br>
          <a href="/assets/credits.txt" target="_blank" rel="noopener">Asset notices</a></p>
        </details>
      </main>
      <section id="hud" class="hud" aria-label="Flight instruments" hidden>
        <div id="impact-reticle" class="impact-reticle" role="img" aria-label="Predicted bomb impact" hidden><span>IMPACT</span></div>
        <div class="score-card"><span class="eyebrow">TOTAL SCORE</span><strong id="score">0000</strong><span id="level">PASS 01 / LEVEL 01</span></div>
        <div class="miss-card"><span class="eyebrow">MISSES</span><strong id="misses">0 / 3</strong><button id="pause" class="pause-button" aria-label="Pause flight">PAUSE <kbd>ESC</kbd></button></div>
        <div class="flight-tape"><span id="altitude">ALT 155</span><span id="speed">SPD 76</span><span id="damage">AIRFRAME OK</span></div>
        <div class="result" role="status" aria-live="polite"><div id="result"></div><small id="timing"></small></div>
        <div class="release-panel"><span id="flight-status" role="status">CRUISING / FINDING TARGET</span><strong id="release-hint">STAND BY</strong><span id="aim-readout">IMPACT ASSIST ON</span></div>
        <button id="assist-toggle" class="assist-button"><span id="assist-label">IMPACT ASSIST: ON</span> <kbd>A</kbd></button>
        <button id="touch-release" class="touch-release" aria-label="Release bomb">RELEASE</button>
      </section>
      <div id="notification" class="notification" role="alert" hidden></div>
      <footer><span>KESTREL F/B-01 <span class="separator">/</span> <span id="range-name"></span></span><span id="footer-note">BROWSER FLIGHT EXPERIMENT</span></footer>
    `;
    this.panel = this.get('#panel');
    this.notification = this.get('#notification');
    this.scoreList = this.get('#score-list');
    this.get<HTMLSelectElement>('#terrain').value = settings.terrain;
    this.updateTerrainLabel();
    this.get<HTMLSelectElement>('#quality').value = settings.quality;
    this.get<HTMLInputElement>('#assist').checked = settings.assist;
    this.get<HTMLInputElement>('#mute').checked = settings.muted;
    this.get<HTMLInputElement>('#volume').value = String(settings.volume * 100);
    this.get('#start').onclick = () => actions.start(false);
    this.get('#daily').onclick = () => actions.start(true);
    if (actions.multiplayer) {
      const button = document.createElement('button');
      button.id = 'private-flight'; button.className = 'secondary'; button.textContent = 'PRIVATE FLIGHT'; button.hidden = true;
      button.onclick = actions.multiplayer; this.get('#start-actions').append(button);
    }
    this.get('#pause').onclick = actions.pause;
    const release = this.get<HTMLButtonElement>('#touch-release');
    bindPress(release, pressed => { if (pressed) actions.release(); });
    release.onclick = event => { if (event.detail === 0) actions.release(); };
    this.get('#resume').onclick = actions.resume;
    this.get('#quit').onclick = actions.menu;
    this.get('#retry').onclick = () => location.reload();
    const settingsChanged = () => {
      const quality = this.get<HTMLSelectElement>('#quality').value;
      const terrain = this.get<HTMLSelectElement>('#terrain').value;
      if (quality !== 'low' && quality !== 'medium' && quality !== 'high') throw new Error('Invalid graphics quality.');
      if (!isTerrainTheme(terrain)) throw new Error('Invalid terrain choice.');
      const next: Settings = {
        quality: quality as Quality, assist: this.get<HTMLInputElement>('#assist').checked,
        muted: this.get<HTMLInputElement>('#mute').checked, volume: Number(this.get<HTMLInputElement>('#volume').value) / 100,
        terrain,
      };
      if (actions.settings(next)) {
        this.settings = next;
        this.updateTerrainLabel();
      } else this.get<HTMLSelectElement>('#terrain').value = this.settings.terrain;
    };
    for (const id of ['#terrain', '#quality', '#assist', '#mute', '#volume']) this.get(id).onchange = settingsChanged;
    for (const button of app.querySelectorAll<HTMLButtonElement>('[data-course]')) {
      button.onclick = () => {
        const terrain = this.get<HTMLSelectElement>('#terrain');
        if (terrain.disabled || button.dataset.course === terrain.value) return;
        terrain.value = button.dataset.course!;
        settingsChanged();
      };
    }
    this.get('#assist-toggle').onclick = () => {
      this.get<HTMLInputElement>('#assist').checked = !this.settings.assist;
      settingsChanged();
    };
  }

  multiplayerAvailable(available: boolean, preview = false): void {
    const button = this.app.querySelector<HTMLButtonElement>('#private-flight');
    if (!button) return;
    button.hidden = !available;
    button.textContent = preview ? 'PRIVATE FLIGHT PREVIEW' : 'PRIVATE FLIGHT';
  }
  private get<T extends HTMLElement = HTMLElement>(selector: string): T {
    const element = this.app.querySelector<T>(selector);
    if (!element) throw new Error(`Missing UI control: ${selector}`);
    return element;
  }
  toggleAssist(): void { this.get<HTMLButtonElement>('#assist-toggle').click(); }

  private text(selector: string, value: string): void {
    const element = this.get(selector);
    if (element.textContent !== value) element.textContent = value;
  }

  private updateTerrainLabel(): void {
    const theme = TERRAIN_THEMES[this.settings.terrain];
    this.app.dataset.terrain = this.settings.terrain;
    this.get('#range-name').textContent = theme.range;
    for (const button of this.app.querySelectorAll('[data-course]')) {
      button.setAttribute('aria-pressed', String(button.getAttribute('data-course') === this.settings.terrain));
    }
    if (this.screen === 'menu') this.get('#description').textContent =
      `The pilot flies. You time the drop. Hit the center for 100 points. Three misses end your flight.${this.settings.terrain === 'river-canyon' ? ' Canyon: expert route.' : ''}`;
  }

  show(screen: Screen, run?: Run): void {
    this.screen = screen;
    this.app.dataset.screen = screen;
    const preflight = screen === 'menu' || screen === 'over';
    this.get<HTMLSelectElement>('#terrain').disabled = !preflight;
    this.get('#terrain-note').textContent = preflight
      ? 'Preview your terrain here. Fixed for each flight; River Canyon is harder.'
      : 'Terrain is fixed for this flight. Choose again before your next flight.';
    this.panel.hidden = screen === 'playing' || screen === 'ending';
    this.get('#hud').hidden = screen !== 'playing' && screen !== 'ending';
    this.get('#start-actions').hidden = screen !== 'menu' && screen !== 'over';
    this.get('#daily').hidden = !preflight;
    this.get('#session-name').textContent = run?.dailyDate && screen !== 'menu'
      ? `DAILY FLIGHT / ${run.dailyDate} UTC` : 'SOLO TRAINING RANGE';
    this.get('#pause-actions').hidden = screen !== 'paused';
    this.get('#quit').hidden = screen === 'paused' && run?.status === 'over';
    this.get('#retry-actions').hidden = screen !== 'error';
    this.get('#instructions').hidden = screen !== 'menu';
    this.get('#courses').hidden = screen !== 'menu';
    for (const id of ['#settings', '#records', '#credits']) this.get(id).hidden = screen === 'loading' || screen === 'error';
    const title = this.get('#title'), description = this.get('#description');
    if (screen === 'menu') {
      title.innerHTML = 'LOW <em>PASS</em>';
      this.panel.scrollTop = 0;
      this.updateTerrainLabel();
      this.get('#start').innerHTML = 'BEGIN FLIGHT <span>↗</span>';
    } else if (screen === 'paused') {
      title.innerHTML = 'Holding<br><em>position.</em>';
      description.textContent = run?.status === 'over'
        ? 'The final missile sequence is paused. Your completed score has already been saved.'
        : 'Your flight is paused. Resume when you are ready, or end this run without saving a score.';
    } else if (screen === 'over' && run) {
      title.innerHTML = 'Aircraft<br><em>lost.</em>';
      const daily = run.dailyDate ? `${TERRAIN_THEMES[run.terrain].label} / ${run.dailyDate} UTC / ${run.assisted ? 'Assisted' : 'Unassisted'}. ${run.bestStreak >= 3 ? 'Daily goal reached!' : 'Daily goal missed.'} ` : '';
      description.textContent = `${daily}${run.score.toLocaleString()} points. ${run.resolved} targets. Best hit streak: ${run.bestStreak}. Three misses let a missile through. Your completed run is saved locally when browser storage is available.`;
      this.get('#start').innerHTML = 'FLY AGAIN <span>↗</span>';
    } else if (screen === 'error') title.innerHTML = 'Flight<br><em>interrupted.</em>';
    const focus = screen === 'paused' ? '#resume' : screen === 'menu' || screen === 'over' ? '#start' : screen === 'error' ? '#retry' : null;
    if (focus) this.get(focus).focus({ preventScroll: true });
  }
  loading(message: string): void { this.get('#description').textContent = message; }
  error(message: string): void { this.show('error'); this.get('#description').textContent = message; }
  warn(message: string): void {
    console.warn(message);
    this.notification.hidden = false;
    this.notification.textContent = message;
  }
  scores(scores: readonly Score[]): void {
    this.get('#best-flight').textContent = scores.length ? `SOLO BEST / ${Math.max(...scores.map(s => s.score)).toLocaleString()}` : 'SOLO / FIRST FLIGHT';
    this.scoreList.replaceChildren();
    if (!scores.length) {
      const empty = document.createElement('li');
      empty.textContent = 'No completed flights yet. Make your first pass.';
      this.scoreList.append(empty);
    }
    for (const score of scores) {
      const row = document.createElement('li');
      row.textContent = `${score.score.toLocaleString()} pts / ${new Date(score.date).toLocaleDateString()} / ${score.assisted ? 'assisted' : 'unassisted'}`;
      this.scoreList.append(row);
    }
  }
  update(run: Run, prediction: Vec3 | null, projected: { x: number; y: number } | null,
    finale: FinalePhase | null, missileActive: boolean, damageLevel: number): void {
    this.app.dataset.finale = finale ?? 'none';
    this.app.dataset.missile = String(missileActive);
    this.app.dataset.damage = String(damageLevel);
    this.app.dataset.targetKind = run.encounter.targetKind;
    this.app.dataset.impactKind = run.result?.impact?.kind ?? 'none';
    this.app.dataset.predictionKind = prediction ? run.surface.wet(prediction.x, prediction.z) ? 'water' : 'ground' : 'none';
    if (this.screen !== 'playing' && this.screen !== 'ending') return;
    const pose = run.pose, d = difficulty(run.encounter.id - 1);
    this.text('#score', String(run.score).padStart(4, '0'));
    const progress = run.dailyDate ? run.bestStreak >= 3 ? 'DAILY COMPLETE' : `STREAK ${run.streak} / 3`
      : `LEVEL ${String(d.level).padStart(2, '0')}`;
    this.text('#level', `PASS ${String(run.encounter.id).padStart(2, '0')} / ${progress}`);
    this.text('#misses', `${run.misses} / ${MAX_MISSES}`);
    this.text('#altitude', `ALT ${Math.round(pose.position.y - 12)}`);
    this.text('#speed', `SPD ${Math.round(run.surface.canyon ? speedOf(pose) : pose.velocity.z)}`);
    this.text('#damage', finale === 'destroyed' || finale === 'complete' ? 'AIRFRAME LOST'
      : damageLevel === 2 ? 'CRITICAL DAMAGE' : damageLevel === 1 ? 'AIRFRAME DAMAGED' : 'AIRFRAME OK');
    let label = 'CRUISING / FINDING TARGET', hint = 'STAND BY';
    if (run.ready) { label = 'TARGET ACQUIRED / BOMB READY'; hint = 'SPACE TO RELEASE'; }
    if (run.bomb) { label = 'BOMB AWAY / TRACKING IMPACT'; hint = 'WATCH YOUR DROP'; }
    if (run.result) { label = 'PASS COMPLETE / CLIMBING'; hint = 'NEXT TARGET AHEAD'; }
    if (this.screen === 'ending') {
      label = finale === 'incoming' ? 'MISSILE LOCK / EVASION FAILED' : 'AIRCRAFT DESTROYED';
      hint = finale === 'incoming' ? 'MISSILE INBOUND' : 'FLIGHT LOST';
    }
    this.text('#flight-status', label);
    this.text('#release-hint', hint);
    const predictedScore = prediction ? contactAccuracy(prediction, run.encounter.target, run.surface) : 0;
    this.text('#aim-readout', this.screen === 'ending' ? 'THREE MISSES / RUN ENDED' : this.settings.assist
      ? run.ready ? `PREDICTED ACCURACY ${predictedScore}%` : 'IMPACT ASSIST ON'
      : 'IMPACT ASSIST OFF / VISUAL RELEASE');
    this.get('#aim-readout').dataset.accuracy = String(predictedScore);
    const reticle = this.get('#impact-reticle');
    reticle.hidden = !this.settings.assist || !run.ready || !projected || this.screen !== 'playing';
    if (projected && !reticle.hidden) {
      reticle.style.left = `${projected.x * 100}%`;
      reticle.style.top = `${projected.y * 100}%`;
      reticle.classList.toggle('on-target', predictedScore > 0);
    }
    this.get('#assist-toggle').hidden = this.screen === 'ending';
    this.get('#touch-release').hidden = this.screen !== 'playing';
    this.text('#assist-label', `IMPACT ASSIST: ${this.settings.assist ? 'ON' : 'OFF'}`);
    const result = this.get('#result');
    const resultId = String(run.result?.id ?? '');
    if (result.dataset.pass !== resultId) {
      result.dataset.pass = resultId;
      const streak = run.streak > 1 ? ` / ${run.streak} IN A ROW` : '';
      const hit = (run.result?.points ?? 0) >= 95 ? 'PRECISION HIT' : 'ON TARGET';
      const miss = !run.result?.impact ? 'NO RELEASE' : run.result.impact.kind === 'water' ? 'SPLASH' : 'OUTSIDE THE RINGS';
      result.textContent = run.result ? run.result.points ? `+${run.result.points} / ${hit}${streak}` : `MISS / ${miss}` : '';
      result.classList.toggle('miss', run.result?.points === 0);
      const ms = Math.round((run.releaseTime ?? 0) * 1000);
      this.get('#timing').textContent = !run.result || run.releaseTime === null ? ''
        : ms === 0 ? 'PERFECT TIMING' : `RELEASE / ${Math.abs(ms)} ms ${ms < 0 ? 'EARLY' : 'LATE'}`;
    }
    this.app.dataset.encounter = String(run.encounter.id);
    this.app.dataset.ready = String(run.ready);
  }
}
