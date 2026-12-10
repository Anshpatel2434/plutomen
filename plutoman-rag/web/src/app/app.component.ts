import { Component, OnInit } from '@angular/core';
import { CommonModule } from '@angular/common';
import { FormsModule } from '@angular/forms';
import { ApiService, ResultTable, RetrievalHit, SearchFilters, UploadItem, UploadLimits } from './api.service';

/** sessionStorage key for the signed-in token (cleared when the tab closes). */
const TOKEN_KEY = 'nexus.token';

interface ChatMessage {
  role: 'user' | 'assistant';
  content: string;
  citations?: { sopId: string; sectionPath: string | null; poid?: string | null; page?: string | null }[];
  results?: RetrievalHit[];
  pending?: boolean;
  /** What the assistant is doing while the answer is on its way. */
  stage?: string;
  /** True while `content` is the unchecked draft being written. */
  draft?: boolean;
  tables?: ResultTable[];
  coverage?: { reportsTotal: number; reportsInResult: number | null };
}

const STAGE_LABEL: Record<string, string> = {
  searching: 'Searching the reports',
  writing: 'Writing the answer',
  checking: 'Checking the answer against the records',
};

/** Rows of a table shown before "Show all". */
const TABLE_PREVIEW_ROWS = 8;

@Component({
  selector: 'app-root',
  standalone: true,
  imports: [CommonModule, FormsModule],
  templateUrl: './app.component.html',
  styleUrl: './app.component.scss',
})
export class AppComponent implements OnInit {
  /** Workspace the signed-in access code belongs to (set by the server). */
  tenantId = '';
  private token = '';
  tokenReady = false;

  // --- sign-in ---
  accessCode = '';
  signingIn = false;
  signInError: string | null = null;

  // --- conversation state ---
  conversationId: string | null = null;
  messages: ChatMessage[] = [];
  input = '';
  generate = true;
  filters: SearchFilters = {};
  verdictOptions = ['', 'OK', 'NOT OK'];

  sending = false;
  error: string | null = null;
  searchesToday = 0;

  // --- your documents (uploads) ---
  uploads: UploadItem[] = [];
  uploadLimits: UploadLimits | null = null;
  uploadErrors: string[] = [];
  uploading = 0;
  dragOver = false;
  /** Upload awaiting the inline "Remove / Keep" choice (no browser dialogs). */
  confirmRemoveId: string | null = null;
  private pollTimer: ReturnType<typeof setTimeout> | null = null;

  constructor(private api: ApiService) {}

  async ngOnInit(): Promise<void> {
    // Keep the session across reloads of this tab only (not across browsers).
    const saved = sessionStorage.getItem(TOKEN_KEY);
    if (!saved) return;
    try {
      const me = await this.api.me(saved);
      await this.startSession(saved, me.tenantId);
    } catch {
      sessionStorage.removeItem(TOKEN_KEY); // expired or from another installation
    }
  }

  /** Exchange the access code for a token. Each code opens one workspace. */
  async signIn(): Promise<void> {
    const code = this.accessCode.trim();
    if (!code || this.signingIn) return;
    this.signingIn = true;
    this.signInError = null;
    try {
      const res = await this.api.login(code);
      this.accessCode = '';
      await this.startSession(res.token, res.tenantId);
    } catch (e: any) {
      this.signInError =
        e?.status === 401
          ? 'That access code is not valid.'
          : e?.status === 429
            ? 'Too many attempts. Wait 15 minutes and try again.'
            : 'Could not reach the server. Check that Project Nexus is running.';
    } finally {
      this.signingIn = false;
    }
  }

  /** Leave the workspace: forget the token and everything shown for it. */
  signOut(message: string | null = null): void {
    sessionStorage.removeItem(TOKEN_KEY);
    if (this.pollTimer) clearTimeout(this.pollTimer);
    this.pollTimer = null;
    this.token = '';
    this.tenantId = '';
    this.tokenReady = false;
    this.conversationId = null;
    this.messages = [];
    this.uploads = [];
    this.uploadErrors = [];
    this.error = null;
    this.signInError = message;
  }

  private async startSession(token: string, tenantId: string): Promise<void> {
    sessionStorage.setItem(TOKEN_KEY, token);
    this.token = token;
    this.tenantId = tenantId;
    this.tokenReady = true;
    this.error = null;
    this.conversationId = null;
    this.messages = [];
    await Promise.all([this.refreshUsage(), this.refreshUploads()]);
  }

  // --- your documents ----------------------------------------------------------

  /** Reload the upload list; keep polling while anything is still indexing. */
  async refreshUploads(): Promise<void> {
    if (this.pollTimer) clearTimeout(this.pollTimer);
    this.pollTimer = null;
    try {
      const res = await this.api.listUploads(this.token);
      this.uploads = res.uploads;
      this.uploadLimits = res.limits;
    } catch {
      return; // non-fatal: the chat still works without the list
    }
    if (this.uploads.some((u) => u.status === 'queued' || u.status === 'processing')) {
      this.pollTimer = setTimeout(() => this.refreshUploads(), 2000);
    }
  }

  get acceptList(): string {
    return (this.uploadLimits?.extensions ?? ['.pdf', '.xlsx', '.csv', '.txt', '.md']).join(',');
  }

  onFilesPicked(event: Event): void {
    const input = event.target as HTMLInputElement;
    if (input.files) void this.uploadFiles(Array.from(input.files));
    input.value = ''; // allow re-picking the same file
  }

  onDrop(event: DragEvent): void {
    event.preventDefault();
    this.dragOver = false;
    if (event.dataTransfer?.files) void this.uploadFiles(Array.from(event.dataTransfer.files));
  }

  async uploadFiles(files: File[]): Promise<void> {
    if (!this.tokenReady || files.length === 0) return;
    this.uploadErrors = [];
    const maxBytes = (this.uploadLimits?.maxMb ?? 15) * 1024 * 1024;
    for (const file of files) {
      if (file.size > maxBytes) {
        this.uploadErrors.push(`${file.name}: larger than ${this.uploadLimits?.maxMb ?? 15} MB`);
        continue;
      }
      this.uploading++;
      try {
        await this.api.uploadFile(this.token, file);
      } catch (e: any) {
        this.uploadErrors.push(`${file.name}: ${e?.error?.error ?? 'upload failed'}`);
      } finally {
        this.uploading--;
      }
    }
    await this.refreshUploads();
  }

  async removeUpload(u: UploadItem): Promise<void> {
    this.confirmRemoveId = null;
    try {
      await this.api.deleteUpload(this.token, u.id);
    } catch {
      this.uploadErrors = [`${u.filename}: could not be removed`];
    }
    await this.refreshUploads();
  }

  formatSize(bytes: number): string {
    return bytes >= 1024 * 1024 ? `${(bytes / 1024 / 1024).toFixed(1)} MB` : `${Math.max(1, Math.round(bytes / 1024))} KB`;
  }

  newConversation(): void {
    this.conversationId = null;
    this.messages = [];
    this.error = null;
  }

  private cleanFilters(): SearchFilters {
    const f: SearchFilters = {};
    if (this.filters.site?.trim()) f.site = this.filters.site.trim();
    if (this.filters.vendor?.trim()) f.vendor = this.filters.vendor.trim();
    if (this.filters.verdict) f.verdict = this.filters.verdict;
    return f;
  }

  /** Sources shown in the side panel = the latest assistant turn's results. */
  get latestResults(): RetrievalHit[] {
    for (let i = this.messages.length - 1; i >= 0; i--) {
      const m = this.messages[i];
      if (m.role === 'assistant' && m.results) return m.results;
    }
    return [];
  }

  async send(): Promise<void> {
    const text = this.input.trim();
    if (!text || !this.tokenReady || this.sending) return;
    this.error = null;
    this.messages.push({ role: 'user', content: text });
    const placeholder: ChatMessage = { role: 'assistant', content: '', pending: true };
    this.messages.push(placeholder);
    this.input = '';
    this.sending = true;
    try {
      const res = await this.api.chatStream(
        this.token,
        {
          conversationId: this.conversationId,
          message: text,
          filters: this.cleanFilters(),
          generate: this.generate,
        },
        {
          onStage: (stage) => (placeholder.stage = STAGE_LABEL[stage] ?? ''),
          onDelta: (piece) => {
            placeholder.pending = false;
            placeholder.draft = true;
            placeholder.content += piece;
          },
        }
      );
      this.conversationId = res.conversationId;
      placeholder.pending = false;
      placeholder.draft = false;
      placeholder.stage = '';
      placeholder.tables = (res.tables ?? []).filter((t) => t.rows.length > 0);
      placeholder.coverage = res.coverage;
      placeholder.content =
        res.answer ??
        (res.results.length
          ? '(Retrieval-only — generation off. See sources on the right.)'
          : 'No matching content found for this tenant.');
      placeholder.citations = res.citations;
      placeholder.results = res.results;
    } catch (e: any) {
      placeholder.pending = false;
      if (e?.status === 401) {
        this.signOut('Your session has ended. Sign in again.');
        return;
      } else if (e?.status === 429) {
        placeholder.content = '';
        this.error = 'Rate limited (429) — too many requests this minute. Try again shortly.';
      } else {
        placeholder.content = '';
        this.error = 'Request failed. Check the backend logs.';
      }
      // drop the empty placeholder on error
      this.messages = this.messages.filter((m) => m !== placeholder);
    } finally {
      this.sending = false;
      await this.refreshUsage();
    }
  }

  private async refreshUsage(): Promise<void> {
    try {
      const u = await this.api.usage(this.token);
      this.searchesToday = u.searches;
    } catch {
      /* non-fatal */
    }
  }

  // --- computed tables -----------------------------------------------------------

  /** Tables the user opened in full. */
  private expanded = new Set<ResultTable>();

  /** "pass_rate_percent" -> "Pass rate percent". */
  columnLabel(c: string): string {
    const s = c.replace(/_/g, ' ');
    return s.charAt(0).toUpperCase() + s.slice(1);
  }

  shownRows(t: ResultTable): ResultTable['rows'] {
    return this.expanded.has(t) ? t.rows : t.rows.slice(0, TABLE_PREVIEW_ROWS);
  }

  hiddenRows(t: ResultTable): number {
    return this.expanded.has(t) ? 0 : Math.max(0, t.rows.length - TABLE_PREVIEW_ROWS);
  }

  showAll(t: ResultTable): void {
    this.expanded.add(t);
  }

  isNumber(v: unknown): boolean {
    // Counts arrive from the database as digit strings.
    return typeof v === 'number' || (typeof v === 'string' && /^-?\d+(\.\d+)?$/.test(v));
  }

  /** Segment text for a verdict filter value ('' means no filter). */
  verdictLabel(v: string): string {
    return v === '' ? 'Any' : v === 'NOT OK' ? 'Not OK' : v;
  }

  verdictClass(v: string | null): string {
    if (!v) return 'neutral';
    // CONDITIONAL ("retest pending", "subject to rectification") is neither a
    // pass nor a fail — don't colour it as a pass.
    if (v.toUpperCase() === 'CONDITIONAL') return 'neutral';
    return v.toUpperCase().includes('NOT') ? 'fail' : 'pass';
  }

  /** Turn [sopId | section] citations in the answer text into styled badges. */
  answerSegments(raw: string): { text: string; cite: boolean }[] {
    // The model marks emphasis with ** (Markdown); the page shows plain text.
    const text = raw.replace(/\*\*/g, '');
    const parts: { text: string; cite: boolean }[] = [];
    const re = /\[[^\]]+\]/g;
    let last = 0;
    let m: RegExpExecArray | null;
    while ((m = re.exec(text)) !== null) {
      if (m.index > last) parts.push({ text: text.slice(last, m.index), cite: false });
      parts.push({ text: m[0], cite: true });
      last = m.index + m[0].length;
    }
    if (last < text.length) parts.push({ text: text.slice(last), cite: false });
    return parts;
  }

  /**
   * A source in the golden set's citation form: "POID-1000000001.pdf p.6"
   * (document + printed page). Falls back to the source id when the report
   * was ingested without its PDF twin.
   */
  sourceRef(r: RetrievalHit): string {
    if (!r.poid) return this.shortSop(r.sopId);
    return r.page ? `${r.poid}.pdf p.${r.page}` : `${r.poid}.pdf`;
  }

  /** Whether the latest answer cites this source (a wrong-document citation is a fail). */
  isCited(r: RetrievalHit): boolean {
    for (let i = this.messages.length - 1; i >= 0; i--) {
      const m = this.messages[i];
      if (m.role === 'assistant' && m.results) {
        return (m.citations ?? []).some(
          (c) => c.poid === r.poid && c.page === r.page && c.sectionPath === r.sectionPath
        );
      }
    }
    return false;
  }

  shortSop(sop: string): string {
    return sop.replace(/^demo:/, '').replace(/\.xlsx$/, '');
  }

  example(q: string): void {
    this.input = q;
    this.send();
  }
}
