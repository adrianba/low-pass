import { RoomSession } from '../network/room-session.js';
import type { RoomSessionState } from '../network/room-session.js';
import { invitationLink } from '../network/invitation-link.js';
import { HostAuthClient, HostAuthClientError } from '../network/host-auth-client.js';

export class HostRoomPanel {
  readonly session: RoomSession;
  private readonly auth = new HostAuthClient();
  private email: string | null = null;
  private authError: string | null = null;
  private signingOut = false;
  private gameInProgress = false;
  private roomOpen = false;
  private activityRequest: Promise<void> | null = null;
  private activityQueued = false;
  private readonly activityTimer: ReturnType<typeof setInterval>;
  private disposed = false;
  constructor(private readonly root: HTMLElement) {
    root.classList.add('room-controls');
    root.innerHTML = `
      <h1>Host a private room</h1>
      <p>Sign in with an allowed personal Microsoft account to host. Your guest only needs the room invitation and host approval.</p>
      <section id="host-auth" aria-label="Host sign-in">
        <button id="host-sign-in" type="button" class="primary">SIGN IN WITH MICROSOFT</button>
        <p id="host-email"></p>
        <button id="host-sign-out" type="button" class="secondary">SIGN OUT</button>
      </section>
      <form id="host-create">
        <button id="host-submit" type="submit" class="primary">CREATE ROOM</button>
      </form>
      <section id="host-room" hidden aria-label="Private room">
        <div id="host-invitation-controls">
          <label for="host-invitation">Room invitation</label>
          <input id="host-invitation" readonly autocomplete="off" spellcheck="false">
          <button id="host-copy" type="button" class="secondary">COPY INVITATION</button>
          <label for="host-link">Room join link</label>
          <input id="host-link" readonly autocomplete="off" spellcheck="false">
          <button id="host-copy-link" type="button" class="secondary">COPY JOIN LINK</button>
          <p id="host-expiry"></p>
          <button id="host-renew" type="button" class="secondary">NEW INVITATION</button>
        </div>
        <div id="host-admission" hidden>
          <p>Player 2 is asking to join. Confirm with your friend before admitting them.</p>
          <button id="host-admit" type="button" class="primary">ADMIT PLAYER 2</button>
          <button id="host-deny" type="button" class="secondary">DECLINE</button>
        </div>
        <button id="host-refresh" type="button" class="secondary">REFRESH ROOM</button>
      </section>
      <p id="host-status" role="status"></p>
      <p id="host-error" role="alert"></p>
      <p id="host-copy-status" role="status"></p>
      <button id="host-recheck" type="button" class="secondary">CHECK SERVICE AGAIN</button>
      <button id="host-cancel" type="button" class="secondary">CANCEL / CLOSE ROOM</button>
    `;
    this.session = new RoomSession('host', () => {
      this.render();
      const roomOpen = this.session.state.room !== null;
      if (roomOpen !== this.roomOpen) {
        this.roomOpen = roomOpen;
        void this.refreshActivity();
      }
    });
    this.activityTimer = setInterval(() => {
      if (this.email && (this.gameInProgress || this.roomOpen)) void this.refreshActivity();
    }, 30_000);
    this.get<HTMLFormElement>('#host-create').onsubmit = event => {
      event.preventDefault();
      if (this.signingOut) return;
      void this.session.create().then(() => {
        if (this.session.state.error) void this.refreshAuth();
        if (!this.disposed) this.get(this.session.state.invitation ? '#host-invitation' : '#host-submit').focus();
      });
    };
    this.get('#host-sign-in').onclick = () => { location.assign('/auth/login'); };
    this.get('#host-sign-out').onclick = () => { void this.signOut(); };
    this.get('#host-copy').onclick = () => { void this.copy(); };
    this.get('#host-copy-link').onclick = () => { void this.copy(true); };
    this.get('#host-admit').onclick = () => { void this.session.admit(true); };
    this.get('#host-deny').onclick = () => { void this.session.admit(false); };
    this.get('#host-renew').onclick = () => { void this.session.renew(); };
    this.get('#host-refresh').onclick = () => { void this.session.refresh(); };
    this.get('#host-recheck').onclick = () => { void this.check(); };
    this.get('#host-cancel').onclick = () => { void this.cancel(); };
    this.root.ownerDocument.addEventListener('keydown', this.keydown);
    const callbackResult = new URL(location.href).searchParams.get('auth');
    if (callbackResult) {
      this.authError = callbackResult === 'denied'
        ? 'This Microsoft account is not on the host allow list.' : 'Microsoft sign-in did not complete. Try again.';
      const url = new URL(location.href); url.searchParams.delete('auth');
      history.replaceState(history.state, '', `${url.pathname}${url.search}${url.hash}`);
    }
    this.render(); void this.check();
  }
  private get<T extends HTMLElement = HTMLElement>(selector: string): T {
    const element = this.root.querySelector<T>(selector);
    if (!element) throw new Error('Missing private-room control.');
    return element;
  }
  private text(selector: string, value: string) {
    const element = this.get(selector);
    if (element.textContent !== value) element.textContent = value;
  }
  private async check() {
    await this.session.check();
    if (this.session.state.availability === 'available') await this.refreshAuth();
    if (!this.disposed && this.session.state.availability === 'available') {
      this.get(this.email ? '#host-submit' : '#host-sign-in').focus();
    }
  }
  private async refreshAuth(): Promise<void> {
    try {
      const result = await this.auth.session();
      this.email = result.authenticated ? result.email : null;
      this.authError = null;
      if (this.email && (this.gameInProgress || this.roomOpen)) void this.refreshActivity();
    } catch (error) {
      if (!(error instanceof HostAuthClientError)) throw error;
      this.email = null; this.authError = error.message;
    }
    this.render();
  }
  private async signOut(): Promise<void> {
    if (this.signingOut) return;
    this.signingOut = true;
    try {
      await this.session.leave();
      await this.auth.logout();
      this.email = null; this.authError = null;
    } catch (error) {
      if (!(error instanceof HostAuthClientError)) throw error;
      this.authError = error.message;
    } finally {
      this.signingOut = false;
      this.render();
      if (!this.disposed) this.get(this.email ? '#host-sign-out' : '#host-sign-in').focus();
    }
  }
  private readonly keydown = (event: KeyboardEvent) => {
    if (event.code === 'Escape' && !event.repeat && !event.defaultPrevented &&
      this.root.isConnected && this.root.getClientRects().length) { event.preventDefault(); void this.cancel(); }
  };
  private async cancel() {
    if (this.signingOut) return;
    this.text('#host-copy-status', '');
    await this.session.leave();
    if (!this.disposed) this.get(this.email ? '#host-submit' : '#host-sign-in').focus();
  }
  reportGameActivity(gameInProgress: boolean): void {
    if (this.gameInProgress === gameInProgress) return;
    this.gameInProgress = gameInProgress;
    if (this.email) void this.refreshActivity();
  }
  private refreshActivity(): Promise<void> {
    if (!this.email || this.signingOut) return Promise.resolve();
    if (this.activityRequest) {
      this.activityQueued = true;
      return this.activityRequest;
    }
    const request = this.auth.refreshActivity().then(() => {
      if (!this.email || this.signingOut) return;
      this.authError = null;
      this.render();
    }).catch(error => {
      if (!(error instanceof HostAuthClientError)) throw error;
      if (!this.email || this.signingOut) return;
      this.authError = error.message;
      this.render();
    }).finally(() => {
      if (this.activityRequest !== request) return;
      this.activityRequest = null;
      if (this.activityQueued) {
        this.activityQueued = false;
        void this.refreshActivity();
      }
    });
    this.activityRequest = request;
    return request;
  }
  private async copy(link = false) {
    const invitation = this.session.state.invitation;
    if (!invitation) return;
    try {
      await navigator.clipboard.writeText(link ? invitationLink(invitation, location.href) : invitation);
      if (!this.disposed && this.session.state.invitation === invitation) this.text('#host-copy-status', link ? 'Join link copied.' : 'Invitation copied.');
    } catch {
      if (!this.disposed && this.session.state.invitation === invitation) {
        const input = this.get<HTMLInputElement>(link ? '#host-link' : '#host-invitation');
        input.focus(); input.select();
        this.text('#host-copy-status', `Clipboard unavailable. The ${link ? 'join link' : 'invitation'} is selected; copy it manually.`);
      }
    }
  }
  private render() {
    if (this.disposed) return;
    const state = this.session.state, room = state.room;
    this.root.dataset.roomState = state.closing ? 'closing' : room?.state ?? 'empty';
    const signedIn = this.email !== null;
    this.get('#host-create').hidden = room !== null || state.closing || !signedIn;
    this.get('#host-room').hidden = room === null;
    this.get('#host-invitation-controls').hidden = room?.state === 'admitted';
    this.get('#host-sign-in').hidden = signedIn;
    this.get<HTMLButtonElement>('#host-sign-in').disabled = state.busy || state.availability !== 'available';
    this.text('#host-email', signedIn ? `Signed in as ${this.email}.` : '');
    this.get('#host-sign-out').hidden = !signedIn;
    this.get<HTMLButtonElement>('#host-sign-out').disabled = state.busy || this.signingOut;
    this.get<HTMLButtonElement>('#host-submit').disabled = state.busy || this.signingOut || state.availability !== 'available';
    const input = this.get<HTMLInputElement>('#host-invitation');
    if (input.value !== (state.invitation ?? '')) { input.value = state.invitation ?? ''; this.text('#host-copy-status', ''); }
    this.get<HTMLButtonElement>('#host-copy').disabled = state.busy || !state.invitation;
    const link = state.invitation ? invitationLink(state.invitation, location.href) : '';
    if (this.get<HTMLInputElement>('#host-link').value !== link) this.get<HTMLInputElement>('#host-link').value = link;
    this.get<HTMLButtonElement>('#host-copy-link').disabled = state.busy || !state.invitation;
    this.get<HTMLButtonElement>('#host-renew').disabled = state.busy || !room || room.state === 'admitted';
    this.get('#host-admission').hidden = room?.state !== 'pending';
    for (const selector of ['#host-admit', '#host-deny', '#host-refresh']) this.get<HTMLButtonElement>(selector).disabled = state.busy;
    this.get('#host-recheck').hidden = !!room || state.availability === 'available';
    this.get<HTMLButtonElement>('#host-recheck').disabled = state.busy;
    this.get<HTMLButtonElement>('#host-cancel').disabled = state.closing || this.signingOut;
    this.text('#host-expiry', state.invitation && room
      ? `Invitation expires in about ${Math.ceil(room.invitationExpiresInMs / 1000)} seconds.`
      : room?.state === 'admitted' ? 'Invitations are disabled after admission.' : 'Create a new invitation to invite a friend.');
    this.text('#host-status', this.status(state));
    this.text('#host-error', state.error ?? this.authError ?? '');
  }
  private status(state: RoomSessionState): string {
    if (state.closing) return 'Closing the room. Waiting for any outstanding request to finish.';
    if (this.signingOut) return 'Signing out...';
    if (state.busy) return 'Contacting the private-room service...';
    if (state.room?.state === 'admitted') return 'Both players admitted. Each player can now choose CONNECT LOBBY.';
    if (state.room?.state === 'pending') return 'Player 2 is waiting for your admission.';
    if (state.room) return state.invitation ? 'Waiting for your friend to enter the invitation.' : 'Create a new invitation for your friend.';
    return state.availability !== 'available' ? 'Private-room service unavailable. Solo play is unaffected.'
      : this.email ? 'Signed in. Ready to create a private room.'
        : 'Sign in with an allowed personal Microsoft account to host.';
  }
  async dispose(): Promise<void> {
    if (this.disposed) return;
    this.disposed = true; this.root.ownerDocument.removeEventListener('keydown', this.keydown);
    clearInterval(this.activityTimer);
    this.root.replaceChildren(); await this.session.dispose();
  }
}
