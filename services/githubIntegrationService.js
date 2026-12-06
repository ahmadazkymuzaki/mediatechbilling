/**
 * MediaTech Billing — Secure GitHub Repository Integration Service
 *
 * Security Guarantees:
 *  - Zero free-form command execution: strictly spawns git/gh binaries with shell: false and fixed argument arrays.
 *  - Never exposes, logs, or returns Personal Access Tokens, OAuth tokens, passwords, or private keys.
 *  - Enforces non-interactive execution (GIT_TERMINAL_PROMPT=0, GCM_INTERACTIVE=never) so web requests never hang.
 *  - Pre-commit / Pre-push secret file guard blocks .env, .db, settings.json, keystores, service accounts, logs, uploads, and APKs.
 *  - Strictly forbids force-push (--force) and commit history rewriting; halts safely on merge conflicts or diverged branches.
 */
const fs = require('fs');
const path = require('path');
const { spawn } = require('child_process');
const auditService = require('./auditService');
const logger = require('../config/logger');

const REPO_ROOT = path.resolve(__dirname, '..');

const FORBIDDEN_FILE_PATTERNS = [
    /(^|\/)\.env($|\.(?!example$))/i,
    /(^|\/)settings\.json(\.|$)/i,
    /(^|\/)config\/superadmin\.txt$/i,
    /\.(db|db-wal|db-shm|sqlite|sqlite3|sql\.gz|enc|dump)$/i,
    /(^|\/)data\//i,
    /(^|\/)backups\//i,
    /(^|\/)fcm\//i,
    /firebase-adminsdk/i,
    /service[-_]account/i,
    /oauth.*token/i,
    /drive.*cred/i,
    /google-services\.json$/i,
    /\.(jks|keystore|bks|pem|key|p12|pfx)$/i,
    /(keystore|signing)\.properties$/i,
    /\.(apk|aab|idsig|zip)$/i,
    /(^|\/)(private_uploads|public\/uploads|ZTE\/uploads|whatsapp-session|logs)\//i
];

function sanitizeGitText(raw) {
    return String(raw || '')
        .replace(/https?:\/\/[^/\s:@]+:[^/\s@]+@github\.com/gi, 'https://github.com')
        .replace(/\b(ghp|gho|ghu|ghs|ghr)_[A-Za-z0-9_]{16,}\b/g, '[REDACTED_GITHUB_TOKEN]')
        .replace(/\bgithub_pat_[A-Za-z0-9_]{20,}\b/g, '[REDACTED_GITHUB_PAT]')
        .replace(/(Authorization:\s*(Bearer|Basic|token)\s+)[^\s]+/gi, '$1[REDACTED]')
        .replace(/password=[^\r\n]+/gi, 'password=[REDACTED]');
}

function sanitizeRemoteUrl(url) {
    const clean = sanitizeGitText(String(url || '').trim());
    return clean.replace(/https?:\/\/[^/\s@]+@github\.com/gi, 'https://github.com');
}

function parseRepoSlug(remoteUrl) {
    const clean = sanitizeRemoteUrl(remoteUrl);
    const httpsMatch = clean.match(/github\.com[/:]([^/\s]+)\/([^/\s]+?)(?:\.git)?$/i);
    if (!httpsMatch) return { owner: null, name: null, fullName: null, htmlUrl: null };
    const owner = httpsMatch[1];
    const name = httpsMatch[2];
    return {
        owner,
        name,
        fullName: `${owner}/${name}`,
        htmlUrl: `https://github.com/${owner}/${name}`
    };
}

function resolveGitBinary() {
    if (process.platform === 'win32') {
        const candidates = [
            'C:\\Program Files\\Git\\cmd\\git.exe',
            'C:\\Program Files\\Git\\bin\\git.exe'
        ];
        for (const c of candidates) {
            if (fs.existsSync(c)) return c;
        }
    }
    return 'git';
}

function resolveGcmBinary() {
    if (process.platform === 'win32') {
        const c = 'C:\\Program Files\\Git\\mingw64\\bin\\git-credential-manager.exe';
        if (fs.existsSync(c)) return c;
    }
    return null;
}

function resolveGhBinary() {
    const candidates = process.platform === 'win32'
        ? [
            'C:\\Program Files\\GitHub CLI\\gh.exe',
            path.join(process.env.LOCALAPPDATA || '', 'Programs', 'GitHub CLI', 'gh.exe')
        ]
        : ['/usr/bin/gh', '/usr/local/bin/gh'];
    for (const c of candidates) {
        if (c && fs.existsSync(c)) return c;
    }
    return null;
}

class GithubIntegrationService {
    constructor() {
        this.gitBin = resolveGitBinary();
        this.isBusy = false;
    }

    _buildGitArgs(subArgs) {
        // When running behind sanctioned TLS inspection with GIT_SSL_CAINFO on Windows, use OpenSSL backend so CA bundle is honored
        if (process.platform === 'win32' && process.env.GIT_SSL_CAINFO && fs.existsSync(process.env.GIT_SSL_CAINFO)) {
            return ['-c', 'http.sslBackend=openssl', ...subArgs];
        }
        return subArgs;
    }

    _execSafe(binary, args, { stdinText = null, timeoutMs = 45000 } = {}) {
        return new Promise((resolve) => {
            let child;
            try {
                child = spawn(binary, args, {
                    cwd: REPO_ROOT,
                    shell: false,
                    windowsHide: true,
                    env: {
                        ...process.env,
                        GIT_TERMINAL_PROMPT: '0',
                        GCM_INTERACTIVE: 'never',
                        GCM_GUI_PROMPT: 'false',
                        LC_ALL: 'C.UTF-8'
                    }
                });
            } catch (err) {
                return resolve({ code: -1, stdout: '', stderr: sanitizeGitText(err.message) });
            }

            let stdout = '';
            let stderr = '';
            const timer = setTimeout(() => {
                try { child.kill('SIGTERM'); } catch (_) {}
            }, timeoutMs);

            child.stdout.on('data', (d) => { stdout += d.toString('utf8'); });
            child.stderr.on('data', (d) => { stderr += d.toString('utf8'); });

            if (stdinText !== null) {
                child.stdin.write(stdinText);
                child.stdin.end();
            }

            child.on('error', (err) => {
                clearTimeout(timer);
                resolve({ code: -1, stdout: '', stderr: sanitizeGitText(err.message) });
            });

            child.on('close', (code) => {
                clearTimeout(timer);
                resolve({
                    code: code ?? -1,
                    stdout,
                    stderr: sanitizeGitText(stderr)
                });
            });
        });
    }

    async _runGit(subArgs, opts = {}) {
        const res = await this._execSafe(this.gitBin, this._buildGitArgs(subArgs), opts);
        return {
            code: res.code,
            stdout: sanitizeGitText(res.stdout),
            stderr: res.stderr
        };
    }

    /**
     * Detect official GitHub CLI or Git Credential Manager authentication WITHOUT exposing any secret/token.
     */
    async detectAuthenticationStatus(remoteUrl = '') {
        const isSsh = /^git@github\.com:/i.test(String(remoteUrl || '').trim());
        const ghBin = resolveGhBinary();
        const gcmBin = resolveGcmBinary();

        if (ghBin) {
            const ghRes = await this._execSafe(ghBin, ['auth', 'status', '--hostname', 'github.com'], { timeoutMs: 8000 });
            const combined = `${ghRes.stdout}\n${ghRes.stderr}`;
            if (ghRes.code === 0) {
                const acctMatch = combined.match(/account\s+([A-Za-z0-9_-]+)/i);
                return {
                    authenticated: true,
                    method: 'GitHub CLI (gh)',
                    account: acctMatch ? acctMatch[1] : 'Terhubung',
                    ghInstalled: true,
                    gcmInstalled: Boolean(gcmBin)
                };
            }
        }

        if (gcmBin && !isSsh) {
            // Query GCM non-interactively; extract ONLY username=..., discard raw stdout immediately!
            const rawGcm = await new Promise((resolve) => {
                const child = spawn(gcmBin, ['get'], {
                    cwd: REPO_ROOT,
                    shell: false,
                    windowsHide: true,
                    env: { ...process.env, GIT_TERMINAL_PROMPT: '0', GCM_INTERACTIVE: 'never', GCM_GUI_PROMPT: 'false' }
                });
                let buf = '';
                child.stdout.on('data', (d) => { buf += d.toString('utf8'); });
                child.stdin.write('protocol=https\nhost=github.com\n\n');
                child.stdin.end();
                child.on('error', () => resolve({ ok: false, username: null }));
                child.on('close', (code) => {
                    const userMatch = buf.match(/^username=(.+)$/m);
                    const hasSecret = /^password=.+$/m.test(buf);
                    buf = ''; // wipe immediately
                    resolve({
                        ok: code === 0 && hasSecret,
                        username: userMatch ? userMatch[1].trim() : null
                    });
                });
            });

            if (rawGcm.ok) {
                return {
                    authenticated: true,
                    method: 'Git Credential Manager (OAuth)',
                    account: rawGcm.username || 'GitHub Account',
                    ghInstalled: Boolean(ghBin),
                    gcmInstalled: true
                };
            }
        }

        return {
            authenticated: false,
            method: isSsh ? 'SSH Key (Belum Terverifikasi)' : 'Belum Terautentikasi',
            account: null,
            ghInstalled: Boolean(ghBin),
            gcmInstalled: Boolean(gcmBin),
            setupInstructions: [
                'Jalankan `git credential-manager github login --web` atau `git credential-manager github login --device` di terminal resmi untuk mengaktifkan OAuth Git Credential Manager.',
                'Atau instal GitHub CLI (`gh`) lalu jalankan `gh auth login --git-protocol https --web`.'
            ]
        };
    }

    isForbiddenPath(filePath) {
        const normalized = String(filePath || '').replace(/\\/g, '/').replace(/^"|"$/g, '');
        return FORBIDDEN_FILE_PATTERNS.some((rx) => rx.test(normalized));
    }

    /**
     * Parse working tree changes from `git status --porcelain=v1 -uall`
     */
    async _getWorkingTreeChanges() {
        const res = await this._runGit(['status', '--porcelain=v1']);
        if (res.code !== 0) return { total: 0, staged: 0, modified: 0, untracked: 0, conflicted: 0, files: [], blockedSecrets: [] };

        const lines = res.stdout.split(/\r?\n/).filter(Boolean);
        let staged = 0;
        let modified = 0;
        let untracked = 0;
        let conflicted = 0;
        const files = [];
        const blockedSecrets = [];

        for (const line of lines) {
            const xy = line.slice(0, 2);
            const rawPath = line.slice(3).trim();
            const cleanPath = rawPath.includes(' -> ') ? rawPath.split(' -> ').pop().trim() : rawPath;

            if (xy === 'UU' || xy === 'AA' || xy === 'DD' || xy.includes('U')) {
                conflicted++;
            } else if (xy === '??') {
                untracked++;
            } else {
                if (xy[0] !== ' ' && xy[0] !== '?') staged++;
                if (xy[1] !== ' ' && xy[1] !== '?') modified++;
            }

            const forbidden = this.isForbiddenPath(cleanPath);
            if (forbidden) blockedSecrets.push(cleanPath);

            if (files.length < 60) {
                files.push({
                    status: xy.trim() || 'M',
                    path: cleanPath,
                    excludedWarning: forbidden
                });
            }
        }

        return {
            total: lines.length,
            staged,
            modified,
            untracked,
            conflicted,
            files,
            blockedSecrets
        };
    }

    /**
     * Retrieve recent commit history safely.
     */
    async getCommitHistory(limit = 25) {
        const safeLimit = Math.min(100, Math.max(1, parseInt(limit, 10) || 25));
        const fmt = '%H%x1f%h%x1f%an%x1f%ae%x1f%ai%x1f%ar%x1f%s';
        const res = await this._runGit(['log', `-n`, String(safeLimit), `--pretty=format:${fmt}`]);
        if (res.code !== 0 || !res.stdout.trim()) {
            return [];
        }

        return res.stdout
            .trim()
            .split(/\r?\n/)
            .filter(Boolean)
            .map((line) => {
                const [hash, shortHash, author, email, isoDate, relativeDate, subject] = line.split('\x1f');
                return {
                    hash,
                    shortHash,
                    author,
                    email,
                    isoDate,
                    relativeDate,
                    subject
                };
            });
    }

    /**
     * Comprehensive repository & connection status for Admin Dashboard (Section 6).
     */
    async getStatus({ fetchRemote = false } = {}) {
        const verRes = await this._runGit(['--version']);
        const gitInstalled = verRes.code === 0;
        const gitVersion = gitInstalled ? verRes.stdout.trim().replace(/^git version\s+/i, '') : null;
        const hasDotGit = fs.existsSync(path.join(REPO_ROOT, '.git'));

        if (!gitInstalled || !hasDotGit) {
            return {
                connected: false,
                gitInstalled,
                gitVersion,
                isGitRepo: hasDotGit,
                syncState: 'uninitialized',
                message: !gitInstalled ? 'Git belum terinstal di server.' : 'Direktori project belum diinisialisasi sebagai Git repository.'
            };
        }

        const [remoteRes, branchRes, userNameRes, userEmailRes] = await Promise.all([
            this._runGit(['remote', 'get-url', 'origin']),
            this._runGit(['symbolic-ref', '--short', 'HEAD']),
            this._runGit(['config', 'user.name']),
            this._runGit(['config', 'user.email'])
        ]);

        const remoteUrl = remoteRes.code === 0 ? sanitizeRemoteUrl(remoteRes.stdout.trim()) : null;
        const repoMeta = parseRepoSlug(remoteUrl);
        const activeBranch = branchRes.code === 0 ? branchRes.stdout.trim() : 'main';

        if (fetchRemote && remoteUrl) {
            await this._runGit(['fetch', 'origin', '--prune'], { timeoutMs: 25000 }).catch(() => {});
        }

        const [auth, changes, commits, headCheck] = await Promise.all([
            this.detectAuthenticationStatus(remoteUrl),
            this._getWorkingTreeChanges(),
            this.getCommitHistory(20),
            this._runGit(['rev-parse', '--verify', 'HEAD'])
        ]);

        const hasCommits = headCheck.code === 0;
        const latestCommit = commits.length > 0 ? commits[0] : null;

        // Determine last push / remote tracking ref status
        let aheadCount = 0;
        let behindCount = 0;
        let lastPushAt = null;
        let hasRemoteBranch = false;

        if (remoteUrl && activeBranch) {
            const remoteRefRes = await this._runGit([
                'for-each-ref',
                '--format=%(objectname:short)|%(committerdate:iso8601)',
                `refs/remotes/origin/${activeBranch}`
            ]);
            if (remoteRefRes.code === 0 && remoteRefRes.stdout.trim()) {
                hasRemoteBranch = true;
                const parts = remoteRefRes.stdout.trim().split('|');
                lastPushAt = parts[1] || null;
            }

            if (hasCommits && hasRemoteBranch) {
                const abRes = await this._runGit(['rev-list', '--left-right', '--count', `HEAD...origin/${activeBranch}`]);
                if (abRes.code === 0 && abRes.stdout.trim()) {
                    const [a, b] = abRes.stdout.trim().split(/\s+/).map((n) => parseInt(n, 10) || 0);
                    aheadCount = a;
                    behindCount = b;
                }
            } else if (hasCommits && !hasRemoteBranch) {
                const cntRes = await this._runGit(['rev-list', '--count', 'HEAD']);
                aheadCount = cntRes.code === 0 ? (parseInt(cntRes.stdout.trim(), 10) || 1) : 1;
            }
        }

        let syncState = 'synced';
        if (changes.conflicted > 0) syncState = 'conflict';
        else if (!remoteUrl) syncState = 'no_remote';
        else if (!hasCommits) syncState = 'initial_uncommitted';
        else if (aheadCount > 0 && behindCount > 0) syncState = 'diverged';
        else if (aheadCount > 0) syncState = 'ahead';
        else if (behindCount > 0) syncState = 'behind';
        else if (changes.total > 0) syncState = 'dirty';

        return {
            connected: Boolean(remoteUrl && auth.authenticated),
            gitInstalled,
            gitVersion,
            isGitRepo: true,
            gitAuthor: {
                name: userNameRes.code === 0 ? userNameRes.stdout.trim() : null,
                email: userEmailRes.code === 0 ? userEmailRes.stdout.trim() : null
            },
            repository: {
                name: repoMeta.name || 'mediatechbilling',
                owner: repoMeta.owner,
                fullName: repoMeta.fullName || 'mediatechbilling',
                remoteUrl,
                htmlUrl: repoMeta.htmlUrl || remoteUrl
            },
            branch: activeBranch,
            hasCommits,
            hasRemoteBranch,
            latestCommit,
            lastPushAt,
            syncState,
            aheadCount,
            behindCount,
            uncommittedCount: changes.total,
            changes,
            auth,
            commits
        };
    }

    /**
     * Action 1: Sync Repository (`git fetch origin --prune` + conflict/divergence check)
     */
    async syncRepository(req, actor) {
        if (this.isBusy) {
            const err = new Error('Operasi Git lain sedang berjalan. Tunggu beberapa detik.');
            err.statusCode = 409;
            throw err;
        }
        this.isBusy = true;
        try {
            const fetchRes = await this._runGit(['fetch', 'origin', '--prune'], { timeoutMs: 30000 });
            const status = await this.getStatus({ fetchRemote: false });

            await auditService.logAdminAction(
                req,
                'SYNC',
                'GITHUB_INTEGRATION',
                status.repository?.fullName || 'origin',
                `Sinkronisasi status GitHub pada branch ${status.branch} (hasil fetch=${fetchRes.code === 0 ? 'OK' : 'WARN'})`
            ).catch(() => {});

            if (fetchRes.code !== 0) {
                const needsAuth = /Authentication failed|could not read Username|terminal prompts disabled|401|403/i.test(fetchRes.stderr);
                const err = new Error(
                    needsAuth
                        ? 'Autentikasi Git CLI belum terhubung atau kedaluwarsa. Hubungkan menggunakan Git Credential Manager atau GitHub CLI resmi.'
                        : `Gagal mengambil metadata remote origin: ${fetchRes.stderr || 'Unknown Git error'}`
                );
                err.statusCode = needsAuth ? 401 : 400;
                err.statusPayload = status;
                throw err;
            }

            return {
                message: 'Status repository berhasil disinkronkan dengan GitHub origin.',
                status
            };
        } finally {
            this.isBusy = false;
        }
    }

    /**
     * Action 2: Pull Latest Changes (`git pull --ff-only origin <branch>` — never overwrites or force merges)
     */
    async pullLatestChanges(req, actor) {
        if (this.isBusy) {
            const err = new Error('Operasi Git lain sedang berjalan.');
            err.statusCode = 409;
            throw err;
        }
        this.isBusy = true;
        try {
            const preStatus = await this.getStatus({ fetchRemote: true });
            if (preStatus.changes.conflicted > 0) {
                const err = new Error('Ditemukan konflik merge aktif pada working tree. Selesaikan konflik terlebih dahulu.');
                err.statusCode = 409;
                throw err;
            }
            if (preStatus.syncState === 'diverged') {
                const err = new Error('Branch lokal dan GitHub telah bercabang (diverged). Pull otomatis dihentikan agar tidak menimpa commit.');
                err.statusCode = 409;
                throw err;
            }

            const branch = preStatus.branch || 'main';
            if (!preStatus.hasRemoteBranch) {
                return {
                    message: `Branch origin/${branch} belum memiliki commit di remote GitHub.`,
                    status: preStatus
                };
            }

            const pullRes = await this._runGit(['pull', '--ff-only', 'origin', branch], { timeoutMs: 45000 });
            if (pullRes.code !== 0) {
                const err = new Error(`Pull fast-forward dihentikan demi keamanan: ${pullRes.stderr || pullRes.stdout}`);
                err.statusCode = 400;
                throw err;
            }

            const postStatus = await this.getStatus({ fetchRemote: false });
            await auditService.logAdminAction(
                req,
                'PULL',
                'GITHUB_INTEGRATION',
                postStatus.repository?.fullName || 'origin',
                `Pull perubahan terbaru dari origin/${branch} oleh ${actor?.name || 'Super Admin'}`
            ).catch(() => {});

            return {
                message: pullRes.stdout.includes('Already up to date')
                    ? 'Repository lokal sudah berada pada commit terbaru.'
                    : `Berhasil menarik perubahan terbaru dari origin/${branch}.`,
                output: pullRes.stdout.trim(),
                status: postStatus
            };
        } finally {
            this.isBusy = false;
        }
    }

    /**
     * Action 3: Commit (if dirty & message given) and Push Changes safely (`git push -u origin <branch>` — NEVER --force!)
     */
    async pushChanges(req, { commitMessage = '' } = {}, actor) {
        if (this.isBusy) {
            const err = new Error('Operasi Git lain sedang berjalan.');
            err.statusCode = 409;
            throw err;
        }
        this.isBusy = true;
        try {
            const preStatus = await this.getStatus({ fetchRemote: false });
            if (!preStatus.repository?.remoteUrl) {
                const err = new Error('Remote origin belum dikonfigurasi.');
                err.statusCode = 400;
                throw err;
            }
            if (preStatus.changes.conflicted > 0) {
                const err = new Error('Push dibatalkan: terdapat konflik pada repository yang belum diselesaikan.');
                err.statusCode = 409;
                throw err;
            }
            if (!preStatus.auth.authenticated) {
                const err = new Error(
                    'Autentikasi Git CLI belum aktif di server. Jalankan login resmi Git Credential Manager (`git credential-manager github login`) atau GitHub CLI (`gh auth login`) terlebih dahulu.'
                );
                err.statusCode = 401;
                throw err;
            }

            const branch = preStatus.branch || 'main';
            let createdCommit = null;

            // Ensure git author is configured locally before committing
            if (!preStatus.gitAuthor.name) {
                await this._runGit(['config', 'user.name', actor?.name || 'MediaTech Admin']);
            }
            if (!preStatus.gitAuthor.email) {
                const slugOwner = preStatus.repository?.owner || 'mediatech';
                await this._runGit(['config', 'user.email', `${slugOwner}@users.noreply.github.com`]);
            }

            if (preStatus.uncommittedCount > 0) {
                const cleanMsg = String(commitMessage || '').replace(/[\r\n\x00-\x1F]+/g, ' ').trim().slice(0, 140);
                if (!cleanMsg || cleanMsg.length < 5) {
                    const err = new Error('Terdapat perubahan yang belum di-commit. Masukkan pesan commit yang jelas (minimal 5 karakter, contoh: feat: update billing module).');
                    err.statusCode = 400;
                    throw err;
                }

                // Stage files respecting .gitignore
                const addRes = await this._runGit(['add', '-A']);
                if (addRes.code !== 0) {
                    throw new Error(`Gagal melakukan git add: ${addRes.stderr}`);
                }

                // Mandatory Security Check: inspect staged files and immediately unstage & abort if ANY forbidden file slipped in!
                const stagedListRes = await this._runGit(['diff', '--cached', '--name-only']);
                const stagedFiles = stagedListRes.stdout.split(/\r?\n/).filter(Boolean);
                const forbiddenStaged = stagedFiles.filter((f) => this.isForbiddenPath(f));

                if (forbiddenStaged.length > 0) {
                    await this._runGit(['rm', '--cached', '-rf', '--ignore-unmatch', ...forbiddenStaged]);
                    const err = new Error(`KEAMANAN: Push dihentikan karena file sensitif terdeteksi di daftar stage: ${forbiddenStaged.join(', ')}. File tersebut telah dikeluarkan dari Git index.`);
                    err.statusCode = 400;
                    throw err;
                }

                if (stagedFiles.length === 0) {
                    const err = new Error('Tidak ada perubahan valid untuk di-commit (commit kosong tidak diizinkan).');
                    err.statusCode = 400;
                    throw err;
                }

                const commitRes = await this._runGit(['commit', '-m', cleanMsg]);
                if (commitRes.code !== 0) {
                    throw new Error(`Gagal membuat commit: ${commitRes.stderr || commitRes.stdout}`);
                }
                createdCommit = cleanMsg;
            } else if (preStatus.aheadCount === 0 && preStatus.hasRemoteBranch) {
                return {
                    message: 'Tidak ada commit baru maupun perubahan lokal untuk di-push (repository sudah sinkron).',
                    status: preStatus
                };
            }

            // Check remote divergence before pushing (NEVER force push!)
            await this._runGit(['fetch', 'origin', '--prune'], { timeoutMs: 25000 }).catch(() => {});
            const midStatus = await this.getStatus({ fetchRemote: false });
            if (midStatus.behindCount > 0) {
                const err = new Error(
                    `Push dihentikan: branch origin/${branch} memiliki ${midStatus.behindCount} commit lebih baru di GitHub. Jalankan Pull Latest Changes terlebih dahulu.`
                );
                err.statusCode = 409;
                throw err;
            }

            const pushRes = await this._runGit(['push', '-u', 'origin', branch], { timeoutMs: 60000 });
            if (pushRes.code !== 0) {
                const err = new Error(`Gagal melakukan git push ke origin/${branch}: ${pushRes.stderr || pushRes.stdout}`);
                err.statusCode = /non-fast-forward|rejected/i.test(pushRes.stderr) ? 409 : 400;
                throw err;
            }

            const postStatus = await this.getStatus({ fetchRemote: false });
            await auditService.logAdminAction(
                req,
                'PUSH',
                'GITHUB_INTEGRATION',
                postStatus.repository?.fullName || 'origin',
                `Push commit (${postStatus.latestCommit?.shortHash || 'HEAD'}) ke origin/${branch}${createdCommit ? `: "${createdCommit}"` : ''}`
            ).catch(() => {});

            return {
                message: `Berhasil melakukan sinkronisasi & push ke GitHub (${postStatus.repository?.fullName} → ${branch}).`,
                createdCommit,
                latestCommit: postStatus.latestCommit,
                status: postStatus
            };
        } catch (err) {
            logger.warn(`[GITHUB-INTEGRATION] Push halted: ${err.message}`);
            throw err;
        } finally {
            this.isBusy = false;
        }
    }
}

module.exports = new GithubIntegrationService();
