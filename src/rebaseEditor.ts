import * as vscode from 'vscode';
import { GitService, logGitError } from './gitService';
import { TodoCommand, CommitChange } from '../common/types';

// Scheme serving read-only file content from arbitrary git revisions.
// The built-in git: scheme only resolves paths that exist in the working tree
// of the current checkout, which breaks commit diffs - so we render content
// ourselves via `git show <rev>:<path>`.
const IREBASE_GIT_SCHEME = 'irebase-git';

// Object id of the empty tree - parent of root commits
const EMPTY_TREE_ID = '4b825dc642cb6eb9a060e54bf8d69288fbee4904';

class GitContentProvider implements vscode.TextDocumentContentProvider {
    constructor(private readonly gitService: GitService) { }

    async provideTextDocumentContent(uri: vscode.Uri): Promise<string> {
        // uri: irebase-git:/<path>?<commit>
        const commit = uri.query;
        const filePath = uri.path.replace(/^\//, '');
        return this.gitService.getCommitFileContent(commit, filePath);
    }
}

export class RebaseEditorProvider implements vscode.CustomTextEditorProvider {
    public static readonly viewType = 'irebase.gitRebaseTodoEditor';

    public static register(context: vscode.ExtensionContext): vscode.Disposable {
        const provider = new RebaseEditorProvider(context);
        const providerRegistration = vscode.window.registerCustomEditorProvider(RebaseEditorProvider.viewType, provider, {
            webviewOptions: { retainContextWhenHidden: true },
            supportsMultipleEditorsPerDocument: false
        });

        // Read-only git content provider for commit diffs
        const contentProvider = vscode.workspace.registerTextDocumentContentProvider(
            IREBASE_GIT_SCHEME, new GitContentProvider(new GitService())
        );

        return vscode.Disposable.from(providerRegistration, contentProvider);
    }

    constructor(private readonly context: vscode.ExtensionContext) { }

    async resolveCustomTextEditor(
        document: vscode.TextDocument,
        webviewPanel: vscode.WebviewPanel,
        _token: vscode.CancellationToken
    ): Promise<void> {
        const gitService = new GitService();
        const view: vscode.Webview = webviewPanel.webview;
        let preventUpdate: boolean = false;

        view.options = {
            enableScripts: true,
            localResourceRoots: [this.context.extensionUri]
        };

        let config = vscode.workspace.getConfiguration();
        const queryParams = new URLSearchParams(document.uri.query);

        const options = {
            reverseOrder: config.get('irebase.reverseOrder', false),
            actionViewKind: config.get('irebase.actionViewKind', 'buttons'),
            autoCheckConflicts: config.get('irebase.autoCheckConflicts', false),
            continueMode: queryParams.has('continue')
        };

        view.html = this.getWebviewContent(view, options);

        const updateWebview = () => {
            if (!preventUpdate)
                gitService.parseRebaseFile(document).then(commits => {
                    view.postMessage({
                        type: 'update',
                        commits: commits
                    });
                });

            preventUpdate = false;
        };

        const willSaveSubscription = vscode.workspace.onWillSaveTextDocument(e => {
            if (e.document.uri.toString() !== document.uri.toString()) return;

            e.waitUntil(
                this.requestLatestContent(view).then(commands => {
                    preventUpdate = true;
                    const data = gitService.commandsToDo(commands);

                    const fullRange = new vscode.Range(
                        document.positionAt(0),
                        document.positionAt(document.getText().length)
                    );
                    return [vscode.TextEdit.replace(fullRange, data)];
                })
            );
        });
        this.context.subscriptions.push(willSaveSubscription);

        // Listen for document changes from outside
        const changeDocumentSubscription = vscode.workspace.onDidChangeTextDocument(e => {
            if (e.document.uri.toString() === document.uri.toString() && e.contentChanges.length > 0)
                updateWebview();
        });
        this.context.subscriptions.push(changeDocumentSubscription);

        view.onDidReceiveMessage(
            async (message) => {
                switch (message.type) {
                    case 'changed':
                        if (document.isDirty) { return; }
                        preventUpdate = true;
                        await this.quasiUpdate(document);
                        break;
                    case 'saveContinue':
                        await this.saveContinue(document, webviewPanel, gitService);
                        break;
                    case 'abortRebase':
                        await this.abortRebase(webviewPanel, gitService);
                        break;
                    case 'confirmReset':
                        await this.handleConfirmReset(view);
                        break;
                    case 'saveContent':
                        this.resolveContent?.(message.commands);
                        break;
                    case 'commitChanges':
                        await this.commitChanges(view, gitService, message.hash);
                        break;
                    case 'checkConflicts':
                        await this.checkRebaseConflicts(view, gitService, message.commands, message.silent === true);
                        break;
                    case 'changeOrder':
                        await config.update('irebase.reverseOrder', message.order, vscode.ConfigurationTarget.Global);
                        break;
                    case 'findIntersections':
                        await this.findIntersections(view, gitService, message.hash, message.all_commits);
                        break;
                    case 'openDiff':
                        await this.openCommitDiff(gitService, message.hash);
                        break;
                }
            },
            undefined,
            this.context.subscriptions
        );

        webviewPanel.onDidDispose(() => {
            changeDocumentSubscription.dispose();
            willSaveSubscription.dispose();
            gitService.clear();
        });

        updateWebview();
    }

    private async abortRebase(webviewPanel: vscode.WebviewPanel, gitService: GitService) {
        const result = await vscode.window.showWarningMessage(
            'Abort rebase?', { modal: true }, 'Yes'
        );

        if (result === 'Yes') {
            await gitService.abortRebase();
            webviewPanel.dispose();
        }
    }

    private async saveContinue(document: vscode.TextDocument, webviewPanel: vscode.WebviewPanel, gitService: GitService) {
        await document.save();
        await gitService.continueRebase();
        webviewPanel.dispose();
    }

    private async quasiUpdate(document: vscode.TextDocument) {
        // Replace first char on itself to make document modified
        const edit = new vscode.WorkspaceEdit();
        const firstCharRange = new vscode.Range(0, 0, 0, 1);
        const firstChar = document.getText(firstCharRange);

        edit.replace(document.uri, firstCharRange, firstChar);
        await vscode.workspace.applyEdit(edit);
    }

    private async handleConfirmReset(webview: vscode.Webview) {
        const result = await vscode.window.showWarningMessage(
            'Reset to original state?', { modal: true }, 'Yes'
        );

        if (result === 'Yes') {
            // Send a message to the webview to reset the state
            webview.postMessage({ type: 'performReset' });
        }
    }

    private resolveContent?: (commands: TodoCommand[]) => void;

    private requestLatestContent(webview: vscode.Webview): Promise<TodoCommand[]> {
        return new Promise(resolve => {
            this.resolveContent = commands => {
                this.resolveContent = undefined;
                resolve(commands);
            };

            webview.postMessage({ type: 'requestContent' });
        });
    }

    private async commitChanges(webview: vscode.Webview, gitService: GitService, hash: string) {
        const changes: CommitChange[] = await gitService.getCommitChanges(hash);
        webview.postMessage({ type: 'commitChanges', hash: hash, changes: changes });
    }

    // Open a commit diff: the commit's tree against its first parent
    private async openCommitDiff(gitService: GitService, hash: string) {
        try {
            const { stdout } = await gitService.runGitPublic(['rev-list', '--parents', '--no-walk', hash]);
            const parents = stdout.trim().split(/\s+/).slice(1);
            const parentCommit = parents.length > 0 ? parents[0] : EMPTY_TREE_ID;

            const files = await gitService.getCommitDiffFiles(hash);
            if (files.length === 0) {
                vscode.window.showInformationMessage(`Commit ${hash.substring(0, 8)} has no file changes`);
                return;
            }

            const gitUri = (commit: string, filePath: string) => vscode.Uri.from({
                scheme: IREBASE_GIT_SCHEME,
                path: `/${filePath}`,
                query: commit
            });

            // Entry layout: [labelUri, originalUri?, modifiedUri?].
            const entries: Array<[vscode.Uri, vscode.Uri | undefined, vscode.Uri | undefined]> = files.map(f => {
                switch (f.status) {
                    case 'A':
                        return [gitUri(hash, f.path), undefined, gitUri(hash, f.path)];
                    case 'D':
                        return [gitUri(parentCommit, f.path), gitUri(parentCommit, f.path), undefined];
                    default:
                        // M (and C: content diff of the new path against the
                        // copy source is shown via the explicit old path)
                        return [
                            vscode.Uri.file(`${gitService.getWorkspaceRoot()}/${f.path}`),
                            f.oldPath
                                ? gitUri(parentCommit, f.oldPath)
                                : gitUri(parentCommit, f.path),
                            gitUri(hash, f.path)
                        ];
                }
            });

            const subject = await gitService.getCommitSubject(hash);
            const shown = files.slice(0, 3).map(f =>
                f.oldPath
                    ? `${f.oldPath.split('/').pop()} → ${f.path.split('/').pop()}`
                    : f.path.split('/').pop()
            );
            const suffix = files.length > 3 ? ` +${files.length - 3} more` : '';
            const title = `${subject || hash.substring(0, 8)} (${hash.substring(0, 8)}) — ${shown.join(', ')}${suffix}`;
            await vscode.commands.executeCommand('vscode.changes', title, entries);
        } catch (error) {
            logGitError(`Failed to open diff for commit ${hash}`, error);
            vscode.window.showErrorMessage(`Failed to open diff for commit ${hash}`);
        }
    }

    private async findIntersections(webview: vscode.Webview, gitService: GitService, hash: string, allCommits: string[]) {
        const intersections: string[] = await gitService.findIntersections(hash, allCommits);
        webview.postMessage({ type: 'intersections', hash: hash, intersections: intersections});
    }

    private async checkRebaseConflicts(webview: vscode.Webview, gitService: GitService, commands: TodoCommand[], silent: boolean = false) {
        if (commands.length === 0) {
            if (!silent)
                vscode.window.showWarningMessage('No commits to check for rebase plan conflicts');
            return;
        }

        try {
            // Check for conflicts
            const result = await gitService.checkRebasePlan(commands);

            if (result.success) {
                if (!silent)
                    vscode.window.showInformationMessage('No rebase conflicts found');

                // Explicitly send a message to clear any existing conflict flags
                webview.postMessage({
                    type: 'clearConflicts'
                });
            } else if (result.error) {
                // The check itself failed – do not report a false conflict
                if (!silent)
                    vscode.window.showWarningMessage(`Cannot check rebase plan conflicts: ${result.error}`);
                webview.postMessage({
                    type: 'clearConflicts'
                });
            } else {
                if (result.hash) {
                    if (!silent)
                        vscode.window.showErrorMessage('Conflict found in rebase plan');
                    webview.postMessage({
                        type: 'conflictFound',
                        hash: result.hash,
                        conflictFiles: result.conflictFiles
                    });
                }
                else {
                    if (!silent)
                        vscode.window.showErrorMessage('Conflict found in rebase plan');
                    webview.postMessage({
                        type: 'clearConflicts'
                    });
                }
            }
        } catch (error) {
            console.error('Error checking rebase plan conflicts:', error);
            if (!silent)
                vscode.window.showErrorMessage(`Error checking rebase plan conflicts: ${error instanceof Error ? error.message : String(error)}`);
        }
    }

    private getNonce(): string {
        let text = '';
        const possible = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789';

        for (let i = 0; i < 32; i++)
            text += possible.charAt(Math.floor(Math.random() * possible.length));

        return text;
    }

    private getWebviewContent(webview: vscode.Webview, options: any): string {
        const splitDialogUri = webview.asWebviewUri(
            vscode.Uri.joinPath(this.context.extensionUri, 'media', 'splitDialog.js')
        );

        const scriptUri = webview.asWebviewUri(
            vscode.Uri.joinPath(this.context.extensionUri, 'media', 'editor.js')
        );

        const styleUri = webview.asWebviewUri(
            vscode.Uri.joinPath(this.context.extensionUri, 'media', 'rebaseEditor.css')
        );

        const nonce = this.getNonce();

        return `<!DOCTYPE html>
<html lang="en">
<head>
    <meta charset="UTF-8">
    <meta name="viewport" content="width=device-width, initial-scale=1.0">
    <meta http-equiv="Content-Security-Policy" content="default-src 'none'; script-src 'nonce-${nonce}'; style-src ${webview.cspSource} 'unsafe-inline'; img-src ${webview.cspSource} https:; font-src ${webview.cspSource};">
    <title>Interactive git rebase</title>
    <link href="${styleUri}" rel="stylesheet" nonce="${nonce}">
</head>
<body>
    <div class="toolbar">
        <div class="button-group left">
            <button id="reset" title="Reset to original">⟳ Reset</button>
            <button id="undo" title="Undo (Ctrl+Z)">↶ Undo</button>
            <button id="redo" title="Redo (Ctrl+Y)">↷ Redo</button>
            <div class="spacer"></div>
            <button id="add-exec" title="Add exec command">⚙️ Add exec</button>
            <div class="spacer"></div>
            <button id="check">🛡️ Check conflicts</button>
            <div class="spacer"></div>
            <button id="intersect" title="File intersections">🎯 Intersections</button>
        </div>
        <div class="button-group right">
            <div class="search-controls">
                <input id="search" type="text" placeholder="Find...">
                <span id="regex-toggle" class="search-modifier" title="Toggle regex search">.*</span>
                <span id="case-toggle" class="search-modifier" title="Toggle case sensitivity">Aa</span>
            </div>
            ${options.continueMode ? '<button id="continue" class="primary">▶ Continue rebase</button>' : ''}
            <button id="abort" class="primary">🔴 Abort</button>
        </div>
    </div>
    <div class="table-wrap">
        <table>
            <colgroup>
                <col style="width: 30px">
                <col style="width:${options.actionViewKind === 'dropdown' ? '60px' : '180px'}">
                <col>
                <col id="col_author" style="width:200px">
                <col style="width:70px">
                <col style="width:80px">
                <col style="width:25px">
            </colgroup>
            <thead>
                <tr>
                    <th id="order" style="text-align: center"></th>
                    <th>Command</th>
                    <th>Message</th>
                    <th>Author</th>
                    <th>Hash</th>
                    <th>Date</th>
                    <th></th>
                </tr>
            </thead>
            <tbody id="rows"></tbody>
        </table>
    </div>
    <script nonce="${nonce}">
        let reverseOrder = ${options.reverseOrder};
        const actionViewKind = "${options.actionViewKind}";
        const autoCheckConflicts = ${options.autoCheckConflicts};
    </script>
    <script nonce="${nonce}" src="${splitDialogUri}"></script>
    <script nonce="${nonce}" src="${scriptUri}"></script>
</body>
</html>`;
    }
}
