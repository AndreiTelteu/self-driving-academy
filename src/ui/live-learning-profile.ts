import type { ParameterDefinition } from '../profiles';
import { createLearningExplanationPanel } from './learning-explanation';
import type { LearningExplanationSnapshot } from './learning-explanation-format';
import { createProfileHistoryPanel } from './profile-history';
import type { ProfileHistoryRestoreResult } from './profile-history';
import type { ProfileHistorySnapshot } from './profile-history-format';
import { createProfilePanel } from './profile-panel';
import type { ProfilePanelSnapshot } from './profile-panel-format';

/**
 * PBI 274 — live learning/profile dialog.
 *
 * One native `<section role="dialog">` composes the real 077 profile panel, 078 history panel and 104
 * explanation panel plus the explicit import confirmation surface. It reads a host frame only while
 * the dialog is open, writes at most 10 Hz, traps Tab inside itself and closes on Escape through its
 * own surface port. Every listener is attached to an element it owns; there is no `window`/`document`
 * listener. Selecting a version never restores; the 078 two-step confirmation and the import confirm
 * button remain the only explicit actions.
 */
export const LIVE_LEARNING_PROFILE_VERSION = '274-live-learning-profile-ui-v1' as const;

export interface LiveLearningProfileFrame {
  readonly panel: ProfilePanelSnapshot;
  readonly history: ProfileHistorySnapshot;
  readonly explanation: LearningExplanationSnapshot | null;
}

export interface LiveProfileImportPreviewView {
  readonly status: 'VALID' | 'REJECTED';
  readonly fileName: string;
  readonly message: string;
  readonly changes: readonly string[];
  readonly totalChanges: number;
}

export interface LiveProfileImportConfirmView {
  readonly status: 'PENDING' | 'COMMITTED' | 'REJECTED' | 'ALREADY_ACTIVE';
  readonly message: string;
}

export interface LiveLearningProfileOptions {
  /** Host read port. It is invoked only while the dialog is open. */
  readonly read: () => LiveLearningProfileFrame | null;
  readonly catalog?: readonly ParameterDefinition[];
  readonly reservedKeys?: readonly string[];
  readonly learningKeys?: readonly string[];
  readonly select?: (versionId: string) => boolean;
  readonly restore?: (versionId: string) => ProfileHistoryRestoreResult;
  /** Read-only validation of a file; must not write the profile. */
  readonly importPreview?: (fileName: string, text: string) => LiveProfileImportPreviewView | null;
  /** Explicit confirmation; only invoked after a VALID preview. */
  readonly importConfirm?: () => LiveProfileImportConfirmView;
  readonly setSurface?: (open: boolean) => void;
  readonly open?: boolean;
  readonly maximumHz?: number;
  readonly idPrefix?: string;
}

export interface LiveLearningProfileStats {
  readonly version: typeof LIVE_LEARNING_PROFILE_VERSION;
  readonly disposed: boolean;
  readonly open: boolean;
  readonly reads: number;
  readonly skippedClosed: number;
  readonly skippedUnchanged: number;
  readonly renders: number;
  readonly opens: number;
  readonly closes: number;
  readonly escapes: number;
  readonly tabWraps: number;
  readonly focusMoves: number;
  readonly focusRestores: number;
  readonly surfaceCalls: number;
  readonly importPreviews: number;
  readonly importConfirms: number;
  readonly listeners: number;
  readonly globalListeners: 0;
}

export interface LiveLearningProfilePanel {
  readonly version: typeof LIVE_LEARNING_PROFILE_VERSION;
  open(): boolean;
  close(): boolean;
  toggle(): boolean;
  refresh(force?: boolean): 'RENDERED' | 'SKIPPED_CLOSED' | 'SKIPPED_UNCHANGED';
  /** Used by tests and the browser fixture; production also uses the native file input. */
  loadFileText(fileName: string, text: string): LiveProfileImportPreviewView | null;
  confirmImport(): LiveProfileImportConfirmView | null;
  cancelImport(): void;
  isOpen(): boolean;
  getTrigger(): HTMLButtonElement;
  getPanel(): HTMLElement;
  getStats(): LiveLearningProfileStats;
  dispose(): void;
}

const TRIGGER_STYLE =
  'appearance:none;border:1px solid #2d4a3f;border-radius:0.375rem;background:#1c332b;' +
  'color:#f3f7fb;padding:0.35rem 0.75rem;font:inherit;cursor:pointer;';
const DIALOG_STYLE =
  'position:fixed;inset:0;margin:auto;width:min(96vw,72rem);max-height:min(94vh,58rem);' +
  'overflow:auto;padding:1rem 1.25rem 1.5rem;background:#0d1714f2;color:#f3f7fb;' +
  'border:1px solid #2d4a3f;border-radius:0.5rem;z-index:41;box-shadow:0 12px 40px #00000080;';
const CLOSE_STYLE =
  'appearance:none;border:1px solid #9edbb5;border-radius:0.375rem;background:transparent;' +
  'color:#f3f7fb;padding:0.25rem 0.6rem;font:inherit;cursor:pointer;';
const SECTION_STYLE = 'border-top:1px solid #2d4a3f;margin-top:0.8rem;padding-top:0.7rem;';
const HEADING_STYLE = 'font-size:0.95rem;color:#9fe0c5;margin:0 0 0.35rem;';
const NOTE_STYLE = 'margin:0.25rem 0;font-size:0.8125rem;color:#b9cfc5;';
const IMPORT_STYLE =
  'border:1px solid #2d4a3f;border-radius:0.375rem;padding:0.45rem 0.6rem;' +
  'background:#101f1a;color:#d7e6de;';

export function createLiveLearningProfilePanel(
  host: HTMLElement,
  options: LiveLearningProfileOptions,
): LiveLearningProfilePanel {
  const doc = host.ownerDocument;
  if (!doc) throw new Error('Live learning profile panel requires an owned document');
  if (typeof options?.read !== 'function')
    throw new Error('Live learning profile panel requires the host read port');
  if (typeof options.setSurface !== 'function' && options.setSurface !== undefined)
    throw new Error('Live learning profile panel surface port must be a function');
  const maximumHz = options.maximumHz ?? 10;
  if (!Number.isFinite(maximumHz) || maximumHz <= 0 || maximumHz > 60)
    throw new Error('Live learning profile panel write rate');
  const prefix = options.idPrefix ?? 'live-learning-profile';
  if (prefix.length === 0 || prefix.length > 48)
    throw new Error('Live learning profile panel id prefix is invalid');
  const interval = 1000 / maximumHz,
    dialogId = `${prefix}-dialog`,
    titleId = `${prefix}-title`,
    descriptionId = `${prefix}-description`;
  const element = <K extends keyof HTMLElementTagNameMap>(tag: K): HTMLElementTagNameMap[K] =>
    doc.createElement(tag);

  const root = element('div'),
    trigger = element('button'),
    dialog = element('section'),
    header = element('header'),
    title = element('h2'),
    closeButton = element('button'),
    description = element('p'),
    status = element('p'),
    body = element('div'),
    profileSection = element('section'),
    profileHeading = element('h3'),
    profileHost = element('div'),
    explanationSection = element('section'),
    explanationHeading = element('h3'),
    explanationHost = element('div'),
    historySection = element('section'),
    historyHeading = element('h3'),
    historyHost = element('div'),
    importSection = element('section'),
    importHeading = element('h3'),
    importNote = element('p'),
    fileLabel = element('label'),
    fileInput = element('input'),
    importStatus = element('p'),
    importList = element('ul'),
    importActions = element('div'),
    confirmButton = element('button'),
    cancelButton = element('button');

  root.className = 'live-learning-profile';
  root.setAttribute('data-version', LIVE_LEARNING_PROFILE_VERSION);
  trigger.className = 'live-learning-profile__trigger';
  trigger.setAttribute('type', 'button');
  trigger.setAttribute('aria-haspopup', 'dialog');
  trigger.setAttribute('aria-expanded', 'false');
  trigger.setAttribute('aria-controls', dialogId);
  trigger.setAttribute('aria-label', 'Deschide profilul învățat');
  trigger.setAttribute('style', TRIGGER_STYLE);
  trigger.textContent = 'Profil';
  dialog.className = 'live-learning-profile__dialog';
  dialog.setAttribute('id', dialogId);
  dialog.setAttribute('role', 'dialog');
  dialog.setAttribute('aria-modal', 'true');
  dialog.setAttribute('aria-labelledby', titleId);
  dialog.setAttribute('aria-describedby', descriptionId);
  dialog.setAttribute('data-version', LIVE_LEARNING_PROFILE_VERSION);
  dialog.setAttribute('style', DIALOG_STYLE);
  dialog.hidden = true;
  header.className = 'live-learning-profile__header';
  title.className = 'live-learning-profile__title';
  title.setAttribute('id', titleId);
  title.textContent = 'Profilul învățat';
  closeButton.className = 'live-learning-profile__close';
  closeButton.setAttribute('type', 'button');
  closeButton.setAttribute('aria-label', 'Închide profilul');
  closeButton.setAttribute('style', CLOSE_STYLE);
  closeButton.textContent = 'Închide';
  description.className = 'live-learning-profile__description';
  description.setAttribute('id', descriptionId);
  description.textContent =
    'Profilul publicat, explicația ultimei analize, istoricul imuabil și importul validat. ' +
    'Selectarea nu restaurează; restaurarea și importul cer o confirmare explicită.';
  status.className = 'live-learning-profile__status';
  status.setAttribute('role', 'status');
  status.setAttribute('aria-live', 'polite');
  status.setAttribute('aria-atomic', 'true');
  status.textContent = 'Profilul nu a fost citit încă.';
  body.className = 'live-learning-profile__body';
  profileSection.className = 'live-learning-profile__profile';
  profileSection.setAttribute('style', SECTION_STYLE);
  profileHeading.setAttribute('style', HEADING_STYLE);
  profileHeading.textContent = 'Valorile profilului';
  explanationSection.className = 'live-learning-profile__explanation';
  explanationSection.setAttribute('style', SECTION_STYLE);
  explanationHeading.setAttribute('style', HEADING_STYLE);
  explanationHeading.textContent = 'Ce s-a schimbat și de ce';
  historySection.className = 'live-learning-profile__history';
  historySection.setAttribute('style', SECTION_STYLE);
  historyHeading.setAttribute('style', HEADING_STYLE);
  historyHeading.textContent = 'Istoricul versiunilor';
  importSection.className = 'live-learning-profile__import';
  importSection.setAttribute('style', SECTION_STYLE);
  importHeading.setAttribute('style', HEADING_STYLE);
  importHeading.textContent = 'Import profil';
  importNote.setAttribute('style', NOTE_STYLE);
  importNote.textContent =
    'Fișierul este verificat integral înainte de orice scriere. Confirmarea creează o versiune ' +
    'imuabilă prin 109/205/110; un fișier invalid nu schimbă profilul.';
  fileLabel.textContent = 'Fișier profil JSON: ';
  fileLabel.setAttribute('style', NOTE_STYLE);
  fileInput.setAttribute('type', 'file');
  fileInput.setAttribute('accept', '.json,application/json');
  fileInput.setAttribute('data-live-profile-action', 'import-file');
  fileLabel.append(fileInput);
  importStatus.setAttribute('role', 'status');
  importStatus.setAttribute('aria-live', 'polite');
  importStatus.setAttribute('style', IMPORT_STYLE);
  importStatus.className = 'live-learning-profile__import-status';
  importStatus.textContent = 'Niciun fișier verificat.';
  importList.className = 'live-learning-profile__import-changes';
  importList.setAttribute('style', 'margin:0.35rem 0;padding-left:1.1rem;font-size:0.8125rem;');
  confirmButton.setAttribute('type', 'button');
  confirmButton.setAttribute('data-live-profile-action', 'import-confirm');
  confirmButton.textContent = 'Confirmă importul';
  confirmButton.disabled = true;
  confirmButton.setAttribute('aria-disabled', 'true');
  cancelButton.setAttribute('type', 'button');
  cancelButton.setAttribute('data-live-profile-action', 'import-cancel');
  cancelButton.textContent = 'Anulează importul';
  importActions.append(confirmButton, cancelButton);
  importSection.append(
    importHeading,
    importNote,
    fileLabel,
    importStatus,
    importList,
    importActions,
  );
  profileSection.append(profileHeading, profileHost);
  explanationSection.append(explanationHeading, explanationHost);
  historySection.append(historyHeading, historyHost);
  body.append(profileSection, explanationSection, historySection, importSection);
  header.append(title, closeButton);
  dialog.append(header, description, status, body);
  root.append(trigger, dialog);
  host.append(root);

  const profilePanel = createProfilePanel(profileHost, {
    ...(options.catalog === undefined ? {} : { catalog: options.catalog }),
    open: true,
    maximumHz,
  });
  const historyPanel = createProfileHistoryPanel(historyHost, {
    ...(options.reservedKeys === undefined ? {} : { reservedKeys: options.reservedKeys }),
    ...(options.select === undefined ? {} : { select: options.select }),
    ...(options.restore === undefined ? {} : { restore: options.restore }),
    open: true,
    maximumHz,
  });
  const explanationPanel = createLearningExplanationPanel(explanationHost, {
    ...(options.learningKeys === undefined ? {} : { learningKeys: options.learningKeys }),
    maximumHz,
  });

  let opened = options.open === true,
    disposed = false,
    busy = false,
    previousFocus: HTMLElement | null = null,
    lastRefresh = -Infinity,
    lastSignature = '',
    reads = 0,
    skippedClosed = 0,
    skippedUnchanged = 0,
    renders = 0,
    opens = 0,
    closes = 0,
    escapes = 0,
    tabWraps = 0,
    focusMoves = 0,
    focusRestores = 0,
    surfaceCalls = 0,
    importPreviews = 0,
    importConfirms = 0,
    listeners = 3;
  let lastPreview: { fileName: string; profile: LiveProfileImportPreviewView } | null = null;

  const mutate = (action: () => void) => {
    if (busy) throw new Error('Live learning profile panel reentrant');
    busy = true;
    try {
      action();
    } finally {
      busy = false;
    }
  };
  const assertLive = () => {
    if (disposed) throw new Error('Live learning profile panel disposed');
  };
  const set = (node: HTMLElement, value: string) => {
    if (node.textContent === value) return;
    node.textContent = value;
  };
  const attribute = (node: HTMLElement, name: string, value: string) => {
    if (node.getAttribute(name) === value) return;
    node.setAttribute(name, value);
  };
  const focus = (node: HTMLElement) => {
    if (typeof node.focus === 'function') node.focus();
  };
  const canFocus = (node: unknown): node is HTMLElement =>
    typeof node === 'object' && node !== null && typeof (node as HTMLElement).focus === 'function';

  const focusables = (): HTMLElement[] => {
    const list = dialog.querySelectorAll<HTMLElement>(
      'button, input, select, textarea, summary, [href], [tabindex]',
    );
    return [closeButton, ...list].filter((node, index, all) => {
      if (index > 0 && all.indexOf(node) !== index) return false;
      if (node.hasAttribute('disabled')) return false;
      if (node.getAttribute('tabindex') === '-1') return false;
      if (node.getAttribute('aria-hidden') === 'true') return false;
      return !node.hidden;
    });
  };

  const renderImportPreview = (preview: LiveProfileImportPreviewView | null) => {
    importList.textContent = '';
    if (preview === null) {
      set(importStatus, 'Niciun fișier verificat.');
      confirmButton.disabled = true;
      confirmButton.setAttribute('aria-disabled', 'true');
      confirmButton.setAttribute('disabled', '');
      return;
    }
    set(importStatus, `${preview.status} · ${preview.message}`);
    attribute(importStatus, 'data-import-status', preview.status);
    for (const line of preview.changes.slice(0, 12)) {
      const item = element('li');
      item.textContent = line;
      importList.append(item);
    }
    const valid = preview.status === 'VALID' && options.importConfirm !== undefined;
    confirmButton.disabled = !valid;
    confirmButton.setAttribute('aria-disabled', valid ? 'false' : 'true');
    if (valid) confirmButton.removeAttribute('disabled');
    else confirmButton.setAttribute('disabled', '');
  };

  const applyPreview = (preview: LiveProfileImportPreviewView | null): void => {
    importPreviews += 1;
    lastPreview = preview === null ? null : { fileName: preview.fileName, profile: preview };
    renderImportPreview(preview);
  };

  function setOpen(next: boolean): boolean {
    let changed = false;
    mutate(() => {
      assertLive();
      if (opened === next) return;
      opened = next;
      if (opened) {
        previousFocus = canFocus(doc.activeElement) ? (doc.activeElement as HTMLElement) : null;
        dialog.hidden = false;
        attribute(trigger, 'aria-expanded', 'true');
        attribute(root, 'data-open', 'true');
        surfaceCalls += 1;
        options.setSurface?.(true);
        focus(closeButton);
        focusMoves += 1;
        opens += 1;
        profilePanel.open();
        historyPanel.open();
        renderImportPreview(
          lastPreview === null ? null : (lastPreview.profile as LiveProfileImportPreviewView),
        );
      } else {
        closes += 1;
        dialog.hidden = true;
        attribute(trigger, 'aria-expanded', 'false');
        attribute(root, 'data-open', 'false');
        profilePanel.close();
        historyPanel.close();
        surfaceCalls += 1;
        options.setSurface?.(false);
        const target = canFocus(previousFocus) ? previousFocus : trigger;
        previousFocus = null;
        focus(target);
        focusRestores += 1;
      }
      changed = true;
    });
    if (changed && opened) refresh(true);
    return changed;
  }

  function refresh(force = false): 'RENDERED' | 'SKIPPED_CLOSED' | 'SKIPPED_UNCHANGED' {
    let result: 'RENDERED' | 'SKIPPED_CLOSED' | 'SKIPPED_UNCHANGED' = 'SKIPPED_CLOSED';
    mutate(() => {
      assertLive();
      if (!opened) {
        skippedClosed += 1;
        return;
      }
      const at = performance.now();
      if (!force && at - lastRefresh < interval) {
        skippedUnchanged += 1;
        result = 'SKIPPED_UNCHANGED';
        return;
      }
      const frame = options.read();
      reads += 1;
      if (frame === null) {
        set(status, 'Profilul nu este disponibil încă; nu a fost inventată nicio valoare.');
        attribute(root, 'data-state', 'MISSING');
        result = 'RENDERED';
        return;
      }
      const signature = [
        `${frame.panel.profile?.versionId ?? '—'}:${frame.panel.delta?.changes.length ?? 0}:` +
          `${frame.panel.parameters.filter((row) => row.status === 'OBSERVED').length}`,
        frame.history.sessionId,
        frame.history.tick,
        frame.history.currentVersionId ?? '—',
        frame.history.selectedVersionId ?? '—',
        frame.history.restore.action,
        frame.explanation?.signature ?? '—',
      ].join('|');
      profilePanel.update(frame.panel, at);
      historyPanel.update(frame.history, at);
      if (frame.explanation === null) {
        explanationSection.hidden = true;
      } else {
        explanationSection.hidden = false;
        explanationPanel.update(frame.explanation, at);
      }
      const counts = frame.panel.parameters.reduce(
        (total, row) => {
          if (row.status === 'OBSERVED') total.observed += 1;
          else if (row.status === 'UNOBSERVED') total.unobserved += 1;
          else total.reserved += 1;
          return total;
        },
        { observed: 0, unobserved: 0, reserved: 0 },
      );
      set(
        status,
        `Versiunea ${frame.history.currentVersionId ?? '—'} · ${counts.observed} observate, ` +
          `${counts.unobserved} neobservate, ${counts.reserved} rezervate · ` +
          `${frame.history.entries.length} versiuni în istoric.`,
      );
      attribute(root, 'data-state', 'READY');
      attribute(root, 'data-version', frame.history.currentVersionId ?? '');
      attribute(root, 'data-observed', String(counts.observed));
      attribute(root, 'data-unobserved', String(counts.unobserved));
      attribute(root, 'data-reserved', String(counts.reserved));
      attribute(root, 'data-versions', String(frame.history.entries.length));
      if (signature !== lastSignature) {
        lastSignature = signature;
        renders += 1;
      }
      lastRefresh = at;
      result = 'RENDERED';
    });
    return result;
  }

  function onKeyDown(event: KeyboardEvent): void {
    if (disposed || !opened) return;
    if (event.key === 'Escape') {
      event.preventDefault();
      escapes += 1;
      setOpen(false);
      return;
    }
    if (event.key !== 'Tab') return;
    const stops = focusables();
    if (stops.length === 0) return;
    event.preventDefault();
    const index = stops.indexOf(doc.activeElement as HTMLElement);
    const direction = event.shiftKey ? -1 : 1;
    const next =
      index === -1
        ? direction === 1
          ? 0
          : stops.length - 1
        : (index + direction + stops.length) % stops.length;
    if ((index === stops.length - 1 && direction === 1) || (index === 0 && direction === -1))
      tabWraps += 1;
    focus(stops[next]!);
  }

  const loadFileText = (fileName: string, text: string): LiveProfileImportPreviewView | null => {
    if (disposed) return null;
    if (options.importPreview === undefined) {
      set(importStatus, 'Importul nu este conectat la profilul live.');
      return null;
    }
    let preview: LiveProfileImportPreviewView | null = null;
    try {
      preview = options.importPreview(fileName, text);
    } catch (error) {
      preview = {
        status: 'REJECTED',
        fileName,
        message: error instanceof Error ? error.message : 'Fișierul nu a fost validat',
        changes: [],
        totalChanges: 0,
      };
    }
    applyPreview(preview);
    return preview;
  };

  const confirmImport = (): LiveProfileImportConfirmView | null => {
    if (disposed || lastPreview === null || options.importConfirm === undefined) return null;
    const preview = lastPreview.profile as LiveProfileImportPreviewView;
    if (preview.status !== 'VALID') return null;
    let result: LiveProfileImportConfirmView;
    try {
      result = options.importConfirm();
    } catch (error) {
      result = {
        status: 'REJECTED',
        message: error instanceof Error ? error.message : 'Importul a fost refuzat',
      };
    }
    importConfirms += 1;
    set(importStatus, `${result.status} · ${result.message}`);
    attribute(importStatus, 'data-import-status', result.status);
    confirmButton.disabled = true;
    confirmButton.setAttribute('aria-disabled', 'true');
    confirmButton.setAttribute('disabled', '');
    lastPreview = null;
    importList.textContent = '';
    if (result.status !== 'REJECTED') refresh(true);
    return result;
  };

  const cancelImport = (): void => {
    if (disposed) return;
    lastPreview = null;
    importPreviews += 1;
    renderImportPreview(null);
  };

  const onTriggerClick = (): void => {
    if (disposed) return;
    setOpen(!opened);
  };
  const onCloseClick = (): void => {
    if (disposed) return;
    setOpen(false);
  };
  const onFileChange = (): void => {
    const file = fileInput.files?.[0];
    if (file === undefined) return;
    void file.text().then((text) => loadFileText(file.name, text));
  };
  const onConfirmClick = (): void => {
    confirmImport();
  };
  const onCancelClick = (): void => {
    cancelImport();
  };

  trigger.addEventListener('click', onTriggerClick);
  closeButton.addEventListener('click', onCloseClick);
  fileInput.addEventListener('change', onFileChange);
  confirmButton.addEventListener('click', onConfirmClick);
  cancelButton.addEventListener('click', onCancelClick);
  dialog.addEventListener('keydown', onKeyDown);
  listeners = 6;
  attribute(root, 'data-open', opened ? 'true' : 'false');
  if (opened) {
    opened = false;
    setOpen(true);
  }

  return Object.freeze({
    version: LIVE_LEARNING_PROFILE_VERSION,
    open: () => setOpen(true),
    close: () => setOpen(false),
    toggle: () => setOpen(!opened),
    refresh,
    loadFileText,
    confirmImport,
    cancelImport,
    isOpen: () => opened,
    getTrigger: () => trigger,
    getPanel: () => dialog,
    getStats: () =>
      Object.freeze({
        version: LIVE_LEARNING_PROFILE_VERSION,
        disposed,
        open: opened,
        reads,
        skippedClosed,
        skippedUnchanged,
        renders,
        opens,
        closes,
        escapes,
        tabWraps,
        focusMoves,
        focusRestores,
        surfaceCalls,
        importPreviews,
        importConfirms,
        listeners: disposed ? 0 : listeners,
        globalListeners: 0 as const,
      }),
    dispose(): void {
      mutate(() => {
        if (disposed) return;
        if (opened) {
          opened = false;
          surfaceCalls += 1;
          options.setSurface?.(false);
        }
        disposed = true;
        trigger.removeEventListener('click', onTriggerClick);
        closeButton.removeEventListener('click', onCloseClick);
        fileInput.removeEventListener('change', onFileChange);
        confirmButton.removeEventListener('click', onConfirmClick);
        cancelButton.removeEventListener('click', onCancelClick);
        dialog.removeEventListener('keydown', onKeyDown);
        listeners = 0;
        profilePanel.dispose();
        historyPanel.dispose();
        explanationPanel.dispose();
        root.remove();
      });
    },
  });
}

export type LiveLearningProfileAdapter = ReturnType<typeof createLiveLearningProfilePanel>;
