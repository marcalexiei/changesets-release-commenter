import { getExecOutput } from '@actions/exec';

/** Run git and return trimmed stdout, throwing on a non-zero exit. */
async function git(args: ReadonlyArray<string>, cwd: string): Promise<string> {
  // Without quotepath off, a non-ASCII path comes back quoted and escaped, naming no file.
  const { exitCode, stdout, stderr } = await getExecOutput(
    'git',
    ['-c', 'core.quotepath=off', ...args],
    { cwd, silent: true, ignoreReturnCode: true },
  );
  if (exitCode !== 0) {
    throw new Error(`git ${args.join(' ')} failed: ${stderr.trim()}`);
  }
  return stdout.trim();
}

/** Same, split into non-empty lines — for listings like `diff --name-only`. */
async function gitLines(args: ReadonlyArray<string>, cwd: string): Promise<Array<string>> {
  const stdout = await git(args, cwd);
  return stdout.split('\n').filter((line) => line !== '');
}

/** The contents of each `<commit>:<path>` that exists, read by one process however many there are. */
async function gitFiles(specs: ReadonlyArray<string>, cwd: string): Promise<Map<string, string>> {
  const files = new Map<string, string>();
  if (specs.length === 0) {
    return files;
  }
  const { stdout } = await getExecOutput('git', ['cat-file', '--batch'], {
    cwd,
    silent: true,
    input: Buffer.from(`${specs.join('\n')}\n`),
  });
  // Each is a `<sha> blob <size>` line, that many bytes and a newline, or one `<spec> missing` line.
  let rest = Buffer.from(stdout);
  for (const spec of specs) {
    const start = rest.indexOf('\n') + 1;
    const size = / blob (?<size>\d+)$/u.exec(rest.subarray(0, start - 1).toString())?.groups?.size;
    if (size === undefined) {
      rest = rest.subarray(start);
    } else {
      const end = start + Number(size);
      files.set(spec, rest.subarray(start, end).toString());
      rest = rest.subarray(end + 1);
    }
  }
  return files;
}

/** Same, but `null` instead of throwing — for lookups that are allowed to miss. */
async function gitOrNull(args: ReadonlyArray<string>, cwd: string): Promise<string | null> {
  try {
    return await git(args, cwd);
  } catch {
    return null;
  }
}

/** Whether git exited zero — for probes like `cat-file -e` that print nothing on success. */
async function gitSucceeds(args: ReadonlyArray<string>, cwd: string): Promise<boolean> {
  try {
    await git(args, cwd);
    return true;
  } catch {
    return false;
  }
}

export { git, gitFiles, gitLines, gitOrNull, gitSucceeds };
