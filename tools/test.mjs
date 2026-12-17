#!/usr/bin/env node
/**
 * Deterministic test runner for scene-free Node tests (PBI 288).
 *
 * Runs the built-in Node test runner (`node --test`) over `tests/**\/*.test.mjs`
 * (and `.test.js`) in sorted order with `--test-concurrency=1`, no npm
 * dependencies and no browser/DOM/network.
 *
 *   npm test                            # all test files
 *   npm test -- <filter> [<filter>...]  # file path OR test name substring
 *
 * Filters are case-insensitive substrings; multiple filters are OR-ed. A
 * filter invocation that matches no tests exits non-zero so verification
 * commands cannot silently pass on a misnamed filter.
 */
import { spawn } from 'node:child_process';
import { readdir } from 'node:fs/promises';
import { dirname, join, relative, resolve, sep } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { MARKER } from './test-reporter.mjs';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const testsDir = join(root, 'tests');
const reporterPath = pathToFileURL(join(root, 'tools', 'test-reporter.mjs')).href;

async function discoverTests(dir) {
  const out = [];
  async function walk(current) {
    let entries;
    try {
      entries = await readdir(current, { withFileTypes: true });
    } catch (error) {
      if (error.code === 'ENOENT') return;
      throw error;
    }
    entries.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
    for (const entry of entries) {
      const full = join(current, entry.name);
      if (entry.isDirectory()) await walk(full);
      else if (entry.isFile() && /\.test\.m?js$/.test(entry.name)) out.push(full);
    }
  }
  await walk(dir);
  return out
    .map((file) => relative(root, file).split(sep).join('/'))
    .sort();
}

function escapeRegex(text) {
  return text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function caseInsensitivePattern(text) {
  let pattern = '';
  for (const char of text) {
    if (/[a-zA-Z]/.test(char)) {
      pattern += `[${char.toLowerCase()}${char.toUpperCase()}]`;
    } else {
      pattern += escapeRegex(char);
    }
  }
  return pattern;
}

function runSuite(files, namePattern) {
  return new Promise((resolveRun) => {
    const args = ['--test', '--test-concurrency=1', `--test-reporter=${reporterPath}`];
    if (namePattern) args.push(`--test-name-pattern=${namePattern}`);
    args.push(...files);

    const child = spawn(process.execPath, args, {
      cwd: root,
      stdio: ['ignore', 'pipe', 'pipe'],
      windowsHide: true,
    });
    let buffer = '';
    let counts = { tests: 0, pass: 0, fail: 0, skipped: 0 };
    let sawCounts = false;

    const handleLine = (rawLine) => {
      const line = rawLine.endsWith('\r') ? rawLine.slice(0, -1) : rawLine;
      if (line.startsWith(MARKER)) {
        try {
          counts = JSON.parse(line.slice(MARKER.length));
          sawCounts = true;
        } catch {
          process.stdout.write(`${line}\n`);
        }
        return;
      }
      process.stdout.write(`${line}\n`);
    };

    child.stdout.setEncoding('utf8');
    child.stdout.on('data', (chunk) => {
      buffer += chunk;
      let index;
      while ((index = buffer.indexOf('\n')) !== -1) {
        handleLine(buffer.slice(0, index));
        buffer = buffer.slice(index + 1);
      }
    });
    child.stderr.setEncoding('utf8');
    child.stderr.on('data', (chunk) => process.stderr.write(chunk));
    child.on('error', (error) => {
      resolveRun({ status: 1, signal: null, error, counts, sawCounts });
    });
    child.on('close', (status, signal) => {
      if (buffer.length) handleLine(buffer);
      resolveRun({
        status: status ?? (signal ? 1 : 0),
        signal,
        error: null,
        counts,
        sawCounts,
      });
    });
  });
}

async function main() {
  let args = process.argv.slice(2);
  if (args[0] === '--') args = args.slice(1);
  for (const arg of args) {
    if (arg.startsWith('-')) {
      console.error(`test runner: unknown option "${arg}"`);
      process.exitCode = 2;
      return;
    }
    if (arg === '') {
      console.error('test runner: empty filter is not allowed');
      process.exitCode = 2;
      return;
    }
  }
  const filters = args;

  const files = await discoverTests(testsDir);
  if (files.length === 0) {
    console.error('No test files found under tests/ (expected **/*.test.mjs)');
    process.exitCode = 1;
    return;
  }

  const runs = [];
  if (filters.length === 0) {
    runs.push({ files, namePattern: null });
  } else {
    const lowerFilters = filters.map((filter) => filter.toLowerCase());
    const matchesPath = (file) => lowerFilters.some((filter) => file.toLowerCase().includes(filter));
    const pathFiles = files.filter(matchesPath);
    const otherFiles = files.filter((file) => !matchesPath(file));
    if (pathFiles.length) runs.push({ files: pathFiles, namePattern: null });
    if (otherFiles.length) {
      const pattern = filters.map(caseInsensitivePattern).join('|');
      runs.push({ files: otherFiles, namePattern: `(?:${pattern})` });
    }
  }

  const total = { tests: 0, pass: 0, fail: 0, skipped: 0 };
  let failed = false;
  for (const run of runs) {
    const result = await runSuite(run.files, run.namePattern);
    if (result.error) {
      console.error(`Failed to start Node test runner: ${result.error.message}`);
      failed = true;
    }
    if (result.status !== 0) failed = true;
    if (!result.sawCounts) failed = true;
    total.tests += result.counts.tests;
    total.pass += result.counts.pass;
    total.fail += result.counts.fail;
    total.skipped += result.counts.skipped;
  }

  console.log('');
  console.log(`ℹ tests ${total.tests}`);
  console.log(`ℹ pass ${total.pass}`);
  console.log(`ℹ fail ${total.fail}`);
  console.log(`ℹ skipped ${total.skipped}`);

  if (filters.length > 0 && total.tests === 0) {
    console.error(`No tests matched filter(s): ${filters.join(', ')}`);
    process.exitCode = 1;
    return;
  }
  if (failed || total.fail > 0) {
    process.exitCode = 1;
    return;
  }
  process.exitCode = 0;
}

main().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
