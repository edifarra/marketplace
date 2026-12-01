import fs from 'node:fs';
import path from 'node:path';
import { git } from './smart-git.mjs';

const DIRECTORY = 'supabase/migrations';
const FILENAME = /^(\d+)_([a-zA-Z0-9_-]+)\.sql$/;

function inventory(root, commit) {
  if (!/^[a-f0-9]{40}$/.test(commit)) {
    throw new Error('Full migration commit SHA required.');
  }

  const output = git(
    ['ls-tree', '-r', commit, '--', DIRECTORY + '/'],
    { cwd: root }
  );

  const entries = [];

  for (const line of output.split(/\r?\n/).filter(Boolean)) {
    const match = /^100644 blob ([a-f0-9]{40})\t(.+)$/.exec(line);

    if (!match) {
      throw new Error('Unexpected migration tree entry.');
    }

    const [, blob, relative] = match;

    if (!relative.startsWith(DIRECTORY + '/')) {
      throw new Error('Unexpected migration path.');
    }

    const filename = relative.slice(DIRECTORY.length + 1);
    const parsed = FILENAME.exec(filename);

    if (!parsed) {
      throw new Error('Unrecognized migration filename.');
    }

    entries.push({
      version: parsed[1],
      filename,
      relative,
      blob
    });
  }

  if (new Set(entries.map(e => e.version)).size !== entries.length) {
    throw new Error('Duplicate migration versions.');
  }

  return entries.sort((a, b) =>
    a.filename < b.filename ? -1 :
    a.filename > b.filename ? 1 : 0
  );
}

export function deriveMigrationAuthorization({ root, base, target }) {
  git(['merge-base', '--is-ancestor', base, target], { cwd: root });

  const previous = inventory(root, base);
  const current = inventory(root, target);

  const currentByVersion = new Map(
    current.map(entry => [entry.version, entry])
  );

  for (const old of previous) {
    const next = currentByVersion.get(old.version);

    if (!next ||
        next.filename !== old.filename ||
        next.blob !== old.blob) {
      throw new Error(
        'Existing migrations cannot be edited, removed or renamed.'
      );
    }
  }

  const previousVersions = new Set(
    previous.map(entry => entry.version)
  );

  return {
    base,
    target,
    inventory: current,
    authorized: current.filter(
      entry => !previousVersions.has(entry.version)
    )
  };
}

export function assertMigrationWorkspace(root, authorization) {
  const directory = path.join(root, DIRECTORY);

  if (!fs.lstatSync(directory).isDirectory() ||
      fs.realpathSync(directory) !==
        path.join(fs.realpathSync(root), DIRECTORY.split('/').join(path.sep))) {
    throw new Error('Unexpected migration directory.');
  }

  const local = fs.readdirSync(directory).sort();

  const expected = authorization.inventory
    .map(entry => entry.filename)
    .sort();

  if (JSON.stringify(local) !== JSON.stringify(expected)) {
    throw new Error('Migration workspace differs from committed inventory.');
  }

  for (const entry of authorization.inventory) {
    const file = path.join(root, entry.relative);

    if (!fs.lstatSync(file).isFile()) {
      throw new Error('Migration must be a regular file.');
    }

    const actual = git(
      ['hash-object', '--', entry.relative],
      { cwd: root }
    );

    if (actual !== entry.blob) {
      throw new Error('Migration content differs from committed target.');
    }
  }

  return true;
}

export function authorizedPendingMigrations(history, authorization) {
  if (!history ||
      !Array.isArray(history.pending) ||
      !Array.isArray(history.applied)) {
    throw new Error('Invalid migration history.');
  }

  const expected = authorization.inventory.map(entry => entry.version);

  const observed = [...history.applied, ...history.pending];

  if (new Set(observed).size !== observed.length ||
      observed.length !== expected.length ||
      observed.some(version => !expected.includes(version))) {
    throw new Error('Migration history differs from committed inventory.');
  }

  const allowed = new Map(
    authorization.authorized.map(entry => [entry.version, entry])
  );

  for (const version of history.pending) {
    if (!allowed.has(version)) {
      throw new Error(
        'Pending migration outside authorized deployment range.'
      );
    }
  }

  return authorization.authorized.filter(
    entry => history.pending.includes(entry.version)
  );
}
