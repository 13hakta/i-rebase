import * as vscode from 'vscode';
import * as fs from 'fs';
import * as path from 'path';

function cliSearchDirs(): string[] {
    const dirs: string[] = [];

    const appRoot = vscode.env.appRoot || '';
    if (appRoot) {
        if (process.platform === 'darwin')
            dirs.push(path.join(appRoot, 'bin'));
        else {
            dirs.push(path.resolve(appRoot, '../../bin'));
            dirs.push(path.join(appRoot, 'bin'));
            dirs.push(path.join(appRoot, 'bin', 'remote-cli'));
        }
    }

    const execDir = path.dirname(process.execPath || '');
    if (execDir) {
        dirs.push(path.join(execDir, 'bin'));
        dirs.push(path.join(execDir, 'bin', 'remote-cli'));
    }

    return Array.from(new Set(dirs.filter(d => d.length > 0)));
}

// Canonical CLI name of the running host: applicationName from the host's
// own product.json is authoritative and covers every VS Code fork.
function hostCliName(): string | undefined {
    const appRoot = vscode.env.appRoot || '';
    if (!appRoot)
        return undefined;

    try {
        const product = JSON.parse(fs.readFileSync(path.join(appRoot, 'product.json'), 'utf8'));
        const name = product.applicationName;
        return typeof name === 'string' && name.trim() ? name.trim() : undefined;
    } catch {
        return undefined;
    }
}

function safeReadDir(dir: string): fs.Dirent[] | undefined {
    try {
        return fs.readdirSync(dir, { withFileTypes: true });
    } catch {
        return undefined;
    }
}

// Heuristic launcher picker: one <name>.cmd on Windows, one extension-less
// executable elsewhere. Used when the canonical name is unknown.
function pickHeuristicEntry(dir: string): string | undefined {
    const entries = safeReadDir(dir);
    if (!entries)
        return undefined;

    const isServerLauncher = (name: string) => /-server$/i.test(name);

    for (const entry of entries) {
        const lower = entry.name.toLowerCase();
        const isLauncher = process.platform === 'win32'
            ? lower.endsWith('.cmd') && !isServerLauncher(lower)
            : entry.isFile() && !lower.includes('.') && entry.name !== 'node' && !isServerLauncher(lower);

        if (entry.isFile() && isLauncher)
            return path.join(dir, entry.name);
    }

    return undefined;
}

function pickCliEntry(dir: string, cliName: string): string | undefined {
    const entries = safeReadDir(dir);
    if (!entries)
        return undefined;

    const lowerName = cliName.toLowerCase();

    for (const entry of entries) {
        if (!entry.isFile())
            continue;

        const lower = entry.name.toLowerCase();
        if (lower === lowerName || lower === `${lowerName}.cmd` || lower === `${lowerName}.bat` || lower === `${lowerName}.exe`)
            return path.join(dir, entry.name);
    }

    return pickHeuristicEntry(dir);
}

// All existing CLI launchers of the host, best candidate first: canonical
// name match beats the single-launcher heuristic within each search dir.
// Without a known name (unreadable product.json) only the heuristic runs.
function findHostCliCandidates(): string[] {
    const cliName = hostCliName() || '';
    const candidates: string[] = [];

    for (const binDir of cliSearchDirs()) {
        try {
            if (!fs.existsSync(binDir))
                continue;

            const entry = cliName ? pickCliEntry(binDir, cliName) : pickHeuristicEntry(binDir);
            if (entry)
                candidates.push(entry);
        } catch {
            // Try the next location
        }
    }

    return candidates;
}

function toEditorPath(cliPath: string): string {
    if (process.platform !== 'win32')
        return cliPath;

    const normalized = cliPath.replace(/\\/g, '/');
    return /\s/.test(normalized) ? `"${normalized}"` : normalized;
}

// The remote-cli launcher (server installs) talks to the running UI over the
// IPC socket exposed through VSCODE_IPC_HOOK_CLI. Without a live socket it
// fails or hangs, so it must only be used when the hook is present - and the
// socket file must actually exist (stale sockets outlive closed windows).
function isRemoteCliUsable(cliPath: string): boolean {
    if (!cliPath.includes('remote-cli'))
        return true;

    const sock = (process.env.VSCODE_IPC_HOOK_CLI || '').trim();
    if (!sock)
        return false;

    try {
        return fs.statSync(sock).isSocket();
    } catch {
        return false;
    }
}

// Resolve the git sequence editor command used to start interactive rebase.
// Priority: the user's own GIT_SEQUENCE_EDITOR -> host CLI located in the
// install tree. When neither resolves (unknown host, server install), the
// extension does NOT set GIT_SEQUENCE_EDITOR - git then uses the user's
// core.editor / default editor instead of a guessed command.
export function resolveSequenceEditor(): string | undefined {
    const userEditor = (process.env.GIT_SEQUENCE_EDITOR || '').trim();
    if (userEditor)
        return userEditor;

    for (const cliPath of findHostCliCandidates()) {
        if (isRemoteCliUsable(cliPath))
            return `${toEditorPath(cliPath)} --wait`;
    }

    // Unknown host: let git fall back to the user's configured editor
    return undefined;
}
