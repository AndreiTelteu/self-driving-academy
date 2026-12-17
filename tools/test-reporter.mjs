/**
 * Minimal deterministic reporter for tools/test.mjs.
 *
 * Prints one header per test file plus leaf test results, forwards test
 * stdout/stderr, and ends with a machine-readable counts marker that the
 * runner consumes. It deliberately omits durations so output is deterministic.
 */
import { dirname, relative, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');

export const MARKER = '\u001ePBI_TEST_COUNTS ';

function displayFile(file) {
  if (!file) return '';
  return relative(root, file).split(sep).join('/');
}

function indent(text, pad = '    ') {
  return String(text)
    .split('\n')
    .map((line) => pad + line)
    .join('\n');
}

function errorText(error) {
  if (!error) return '';
  return error.cause?.stack ?? error.cause?.message ?? error.stack ?? error.message ?? String(error);
}

function isFileEvent(data, file) {
  if (!file) return false;
  const name = String(data.name ?? '').split('\\').join('/').replace(/^\.\//, '');
  if (name === file) return true;
  const base = file.slice(file.lastIndexOf('/') + 1);
  return !name.includes('/') && name === base;
}

export default async function * reporter(source) {
  let currentFile = null;
  let tests = 0;
  let pass = 0;
  let fail = 0;
  let skipped = 0;

  for await (const event of source) {
    const data = event.data ?? {};

    if (event.type === 'test:stdout' || event.type === 'test:stderr') {
      if (data.message !== undefined) {
        const text = String(data.message);
        yield text.endsWith('\n') ? text : `${text}\n`;
      }
      continue;
    }
    if (event.type !== 'test:pass' && event.type !== 'test:fail') continue;

    const kind = data.details?.type;
    if (kind !== 'test') {
      // Hook failures live on suite events; leaf failures are reported below.
      if (event.type === 'test:fail' && data.details?.error?.cause) {
        const file = displayFile(data.file);
        if (file && file !== currentFile) {
          currentFile = file;
          yield `\n${file}\n`;
        }
        yield `  ✗ ${data.name}\n`;
        yield `${indent(errorText(data.details.error.cause))}\n`;
      }
      continue;
    }

    const file = displayFile(data.file);
    // Node emits a passing file-level wrapper named after the file path.
    // Skip it for counting; a failing wrapper is a real file-load failure.
    if (event.type === 'test:pass' && isFileEvent(data, file)) continue;
    if (file && file !== currentFile) {
      currentFile = file;
      yield `\n${file}\n`;
    }
    const name = data.name ?? '(anonymous)';

    if (event.type === 'test:pass') {
      tests++;
      if ((data.skip !== undefined && data.skip !== false) || data.todo) {
        skipped++;
        yield `  - ${name} (skipped)\n`;
      } else {
        pass++;
        yield `  ✓ ${name}\n`;
      }
    } else {
      tests++;
      fail++;
      yield `  ✗ ${name}\n`;
      if (data.details?.error) yield `${indent(errorText(data.details.error))}\n`;
    }
  }

  yield `${MARKER}${JSON.stringify({ tests, pass, fail, skipped })}\n`;
}
