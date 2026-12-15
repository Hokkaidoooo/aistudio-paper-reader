import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { readFile, writeFile, mkdir, mkdtemp, rm, realpath } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createHash } from 'node:crypto';
import { unzipSync } from 'fflate';
import { unified } from 'unified';
import remarkParse from 'remark-parse';
import remarkGfm from 'remark-gfm';
import remarkMath from 'remark-math';

const workspace = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
let extensionPath = path.resolve(workspace, process.env.AIR_EXTENSION_PATH || 'extension');
assert(!(process.env.AIR_EXTENSION_PATH && process.env.AIR_EXTENSION_ZIP), 'AIR_EXTENSION_PATH 与 AIR_EXTENSION_ZIP 只能设置一个');
const artifactDir = path.join(workspace, 'artifacts');
const fixtureUrl = 'https://aistudio.google.com/prompts/offline-fixture';
const fixture = await readFile(path.join(workspace, 'tests', 'fixture.html'), 'utf8');
const require = createRequire(import.meta.url);
const { chromium } = process.env.AIR_PLAYWRIGHT_MODULE
    ? require(process.env.AIR_PLAYWRIGHT_MODULE) : await import('playwright');
await mkdir(artifactDir, { recursive: true });
const scratch = await mkdtemp(path.join(workspace, '.extension-test-'));
let packageSha256;
let manifest;
let source;
const report = {
    date: new Date().toISOString(),
    checks: [], fixtureRequests: [], externalRequests: [], errors: [],
    cleanup: { path: scratch, removed: false }
};
let context;

async function check(name, action) {
    await action();
    report.checks.push(name);
    console.log(`PASS ${name}`);
}

async function waitForReader(page) {
    await page.getByRole('button', { name: '阅读设置', exact: true }).waitFor();
    assert.equal(await page.locator('#air-reader-controls').count(), 1);
}

async function extensionWorld(page, extensionId) {
    const client = await context.newCDPSession(page);
    const worlds = [];
    client.on('Runtime.executionContextCreated', ({ context: executionContext }) => worlds.push(executionContext));
    await client.send('Runtime.enable');
    const world = worlds.find(item => item.origin === `chrome-extension://${extensionId}`
        || item.name === `chrome-extension://${extensionId}`);
    assert(world, '必须找到最终扩展 content script 的真实隔离世界');
    return {
        async evaluate(expression) {
            const result = await client.send('Runtime.evaluate', {
                contextId: world.id, expression, returnByValue: true, awaitPromise: true
            });
            assert(!result.exceptionDetails, JSON.stringify(result.exceptionDetails));
            return result.result.value;
        },
        detach: () => client.detach()
    };
}

async function inspectExtension() {
    const inspector = await context.newPage();
    try {
        await inspector.goto('chrome://extensions/');
        const extensions = await inspector.evaluate(() => chrome.developerPrivate.getExtensionsInfo({
            includeDisabled: true, includeTerminated: true
        }));
        const candidate = extensions.filter(item => item.name === 'AI Studio 纸间阅读');
        assert.equal(candidate.length, 1, '隔离配置中必须且只能加载一个纸间阅读扩展');
        assert.equal(candidate[0].state, 'ENABLED', JSON.stringify(candidate[0]));
        assert.equal(candidate[0].version, manifest.version);
        assert.equal(candidate[0].runtimeErrors?.length || 0, 0, JSON.stringify(candidate[0].runtimeErrors));
        assert.equal(candidate[0].manifestErrors?.length || 0, 0, JSON.stringify(candidate[0].manifestErrors));
        return candidate[0].id;
    } finally {
        await inspector.close();
    }
}

async function openPopup(extensionId, fixturePage) {
    const popup = await context.newPage();
    // 独立加载真实 popup 文档；活动标签保持为合成对话，消息走扩展原生 API。
    await fixturePage.bringToFront();
    await popup.goto(`chrome-extension://${extensionId}/${manifest.action.default_popup}`);
    await popup.getByRole('button', { name: '调整阅读外观', exact: true }).waitFor();
    await popup.waitForFunction(() => !document.getElementById('open-settings').disabled
        || document.getElementById('status').hasAttribute('data-error'));
    assert(!await popup.locator('#status').getAttribute('data-error'), await popup.locator('#status').textContent());
    assert.match(await popup.locator('#status').textContent(), /已连接 AI Studio/);
    assert.deepEqual(await popup.evaluate(() => window.__airCspViolations), []);
    return popup;
}

async function setTheme(page, theme) {
    await page.getByRole('button', { name: '阅读设置', exact: true }).click();
    await page.locator(`[data-theme="${theme}"]`).click();
    await page.getByRole('button', { name: '关闭阅读设置', exact: true }).click();
}

try {
    if (process.env.AIR_EXTENSION_ZIP) {
        const zipPath = path.resolve(workspace, process.env.AIR_EXTENSION_ZIP);
        const zipBytes = await readFile(zipPath);
        const files = unzipSync(zipBytes);
        assert(Object.hasOwn(files, 'manifest.json'), '最终扩展 ZIP 根目录必须包含 manifest.json');
        extensionPath = path.join(scratch, 'packaged-extension');
        for (const [name, data] of Object.entries(files)) {
            const parts = name.replace(/\/$/, '').split('/');
            assert(!name.includes('\\') && !name.includes(':') && parts.every(part => part && part !== '.' && part !== '..'), `ZIP 路径无效：${name}`);
            const target = path.join(extensionPath, ...parts);
            if (name.endsWith('/')) await mkdir(target, { recursive: true });
            else {
                await mkdir(path.dirname(target), { recursive: true });
                await writeFile(target, data);
            }
        }
        packageSha256 = createHash('sha256').update(zipBytes).digest('hex');
    }
    manifest = JSON.parse(await readFile(path.join(extensionPath, 'manifest.json'), 'utf8'));
    source = await readFile(path.join(extensionPath, 'reader.js'), 'utf8');
    assert.equal(manifest.manifest_version, 3);
    Object.assign(report, {
        version: manifest.version, sourceSha256: createHash('sha256').update(source).digest('hex'),
        extensionPath: path.relative(workspace, extensionPath), packageSha256
    });
    context = await chromium.launchPersistentContext(path.join(scratch, 'profile'), {
        executablePath: process.env.AIR_CHROMIUM_EXECUTABLE,
        channel: 'chromium', headless: true, viewport: { width: 1280, height: 900 },
        acceptDownloads: true, downloadsPath: path.join(scratch, 'downloads'),
        ignoreDefaultArgs: ['--disable-extensions'],
        args: [
            `--disable-extensions-except=${extensionPath}`, `--load-extension=${extensionPath}`,
            '--disable-background-networking', '--disable-component-update', '--disable-sync',
            '--no-first-run', '--disable-default-apps', '--proxy-server=http://127.0.0.1:9',
            '--proxy-bypass-list=<-loopback>', '--host-resolver-rules=MAP * ~NOTFOUND'
        ]
    });
    context.on('page', page => page.on('pageerror', error => report.errors.push(error.message)));
    await context.addInitScript(() => {
        window.__airCspViolations = [];
        document.addEventListener('securitypolicyviolation', event => {
            window.__airCspViolations.push({ directive: event.violatedDirective, blocked: event.blockedURI });
        });
    });
    await context.route('**/*', async route => {
        if (route.request().url() === fixtureUrl) {
            report.fixtureRequests.push(route.request().url());
            await route.fulfill({
                status: 200, contentType: 'text/html; charset=utf-8', body: fixture,
                headers: { 'content-security-policy': "default-src 'none'; script-src 'none'; style-src 'unsafe-inline'; img-src data:; connect-src 'none'; object-src 'none'; require-trusted-types-for 'script'; trusted-types 'none'" }
            });
            return;
        }
        const url = route.request().url();
        if (url.startsWith('chrome-extension://')) {
            await route.continue();
            return;
        }
        report.externalRequests.push(url);
        await route.abort('blockedbyclient');
    });

    let extensionId;
    await check('最终 Manifest V3 扩展真实加载，无清单与运行错误', async () => {
        extensionId = await inspectExtension();
        report.extensionId = extensionId;
    });
    const page = await context.newPage();
    await check('严格 CSP 合成对话自动注入真实 content script，仅出现一个阅读入口', async () => {
        await page.goto(fixtureUrl);
        await waitForReader(page);
        assert(await page.locator('html').getAttribute('data-air-active') !== null);
        assert.equal(await page.locator('#air-reader-page-style').count(), 1);
    });

    await check('popup 一键切换阅读状态，开启和恢复均与页面样式同步', async () => {
        let popup = await openPopup(extensionId, page);
        assert.equal(await popup.locator('#toggle-reading').textContent(), '恢复原版显示');
        assert.equal(await popup.locator('#toggle-reading').getAttribute('aria-pressed'), 'true');
        await popup.locator('body').screenshot({ path: path.join(artifactDir, 'extension-popup.png') });
        let popupClosed = popup.waitForEvent('close');
        await popup.locator('#toggle-reading').click();
        await popupClosed;
        assert.equal(await page.locator('html').evaluate(element => element.hasAttribute('data-air-active')), false);

        popup = await openPopup(extensionId, page);
        assert.equal(await popup.locator('#toggle-reading').textContent(), '开启舒适阅读');
        assert.equal(await popup.locator('#toggle-reading').getAttribute('aria-pressed'), 'false');
        popupClosed = popup.waitForEvent('close');
        await popup.locator('#toggle-reading').click();
        await popupClosed;
        assert.equal(await page.locator('html').evaluate(element => element.hasAttribute('data-air-active')), true);
    });

    await check('popup 设置入口仍可打开外观面板，面板按钮只报告展开状态', async () => {
        const popup = await openPopup(extensionId, page);
        try {
            await popup.locator('#open-settings').click();
            await page.getByRole('dialog', { name: '纸间阅读', exact: true }).waitFor();
            assert(await page.getByRole('dialog', { name: '纸间阅读', exact: true }).isVisible());
            const launcher = page.getByRole('button', { name: '阅读设置', exact: true });
            assert.equal(await launcher.getAttribute('aria-expanded'), 'true');
            assert.equal(await launcher.getAttribute('aria-pressed'), null);
            await page.getByRole('button', { name: '关闭阅读设置', exact: true }).click();
        } finally {
            if (!popup.isClosed()) await popup.close();
        }
    });

    await check('chrome.storage.local 真实持久化主题，并在重载页面后恢复', async () => {
        await setTheme(page, 'night');
        const popup = await openPopup(extensionId, page);
        try {
            await popup.waitForFunction(async () => {
                const values = await chrome.storage.local.get('air-reader-settings-v1');
                return values['air-reader-settings-v1']?.theme === 'night';
            });
            const stored = await popup.evaluate(async () => chrome.storage.local.get('air-reader-settings-v1'));
            report.persistedSettings = stored['air-reader-settings-v1'];
            assert.equal(report.persistedSettings.theme, 'night');
        } finally {
            await popup.close();
        }
        await page.reload();
        await waitForReader(page);
        await page.getByRole('button', { name: '阅读设置', exact: true }).click();
        assert.equal(await page.locator('[data-theme="night"]').getAttribute('aria-pressed'), 'true');
        await page.getByRole('button', { name: '关闭阅读设置', exact: true }).click();
    });

    await check('真实 popup 打开问答并下载 UTF-8 Markdown，组件包裹表格的全部行列完整', async () => {
        const expectedTable = await page.locator('.model table').evaluate(table => {
            const rows = [...table.querySelectorAll('tr')];
            const values = rows.map(row => [...row.cells].map(cell => cell.textContent));
            for (const row of rows) {
                for (const cell of [...row.cells]) {
                    const wrapper = document.createElement('ms-cmark-node');
                    cell.replaceWith(wrapper);
                    wrapper.append(cell);
                }
                if (row.cells.length !== 0) throw new Error('组件包装没有形成零原生 cells 的回归场景');
            }
            return values;
        });
        const popup = await openPopup(extensionId, page);
        try {
            await popup.locator('#record-note').evaluate(button => button.click());
            await page.getByRole('dialog', { name: '记录问答', exact: true }).waitFor();
        } finally {
            if (!popup.isClosed()) await popup.close();
        }
        const body = await page.locator('#note-body').inputValue();
        assert(body.includes('## 我的问题') && body.includes('## AI 回答'));
        assert(body.length > 200);
        assert(await page.locator('#note-error').isHidden(), await page.locator('#note-error').textContent());
        const previewDetails = page.locator('#note-preview').locator('..');
        await previewDetails.locator('summary').click();
        await page.waitForFunction(expectedBody => {
            const root = document.getElementById('air-reader-controls').shadowRoot;
            return root.getElementById('note-preview').value.includes(expectedBody.trim());
        }, body);
        const preview = await page.locator('#note-preview').inputValue();
        const downloadPromise = page.waitForEvent('download');
        await page.locator('#note-download').click();
        const download = await downloadPromise;
        const destination = path.join(scratch, 'downloads', download.suggestedFilename());
        await mkdir(path.dirname(destination), { recursive: true });
        await download.saveAs(destination);
        assert.equal(await download.failure(), null);
        const saved = await readFile(destination, 'utf8');
        assert.equal(saved, preview);
        assert(saved.includes(body.trim()));
        const tables = unified().use(remarkParse).use(remarkGfm).parse(saved).children.filter(node => node.type === 'table');
        assert.equal(tables.length, 1, '实际扩展下载中表格必须能被 Markdown 解析');
        const actualTable = tables[0].children.map(row => row.children.map(cell => cell.children.map(part => {
            assert.equal(part.type, 'text');
            return part.value;
        }).join('')));
        assert.deepEqual(actualTable, expectedTable, '真实扩展提取遗漏单元格或改变行列归属');
        report.table = { rows: actualTable.length, columns: actualTable[0].length, cellsMatch: true };
        assert.match(saved, /source: "https:\/\/aistudio\.google\.com\/prompts\/offline-fixture"/);
        report.download = { filename: download.suggestedFilename(), bytes: Buffer.byteLength(saved), sha256: createHash('sha256').update(saved).digest('hex') };
    });

    await check('真实原生目录选择器接收可信点击，无头取消后按钮与草稿恢复', async () => {
        const before = await page.locator('#note-body').inputValue();
        const world = await extensionWorld(page, extensionId);
        const isNative = await world.evaluate(`(() => {
                window.__airNativeSave = document.defaultView.showDirectoryPicker;
                window.__airSaveClicks = [];
                document.addEventListener('click', event => {
                    if (event.composedPath()[0].id === 'note-save') window.__airSaveClicks.push({ trusted: event.isTrusted, active: navigator.userActivation.isActive });
                }, true);
                return typeof window.__airNativeSave === 'function' && window.__airNativeSave.toString().includes('[native code]');
            })()`);
        assert.equal(isNative, true, '真实扩展必须使用原生选择器');
        assert(await page.locator('#note-save').isEnabled());
        await page.locator('#note-save').click();
        await page.waitForFunction(() => {
            const root = document.getElementById('air-reader-controls').shadowRoot;
            return !root.getElementById('note-error').hidden
                || root.getElementById('note-status').textContent.includes('已取消选择');
        }, null, { timeout: 10000 });
        assert(await page.locator('#note-error').isHidden(), await page.locator('#note-error').textContent());
        assert.match(await page.locator('#note-status').textContent(), /已取消选择/);
        assert.equal(await page.locator('#note-body').inputValue(), before);
        assert(await page.locator('#note-save').isEnabled());
        const trace = await world.evaluate(`({ sameNative: window.__airNativeSave === document.defaultView.showDirectoryPicker, clicks: window.__airSaveClicks })`);
        assert.equal(trace.sameNative, true);
        assert.deepEqual(trace.clicks, [{ trusted: true, active: true }]);
        report.nativePicker = trace;
        await world.detach();
    });

    await check('最终 ZIP 的真实扩展选择一次目录后直接写入两份原生文件，重名保留且无默认下载', async () => {
        const savePage = await context.newPage();
        const downloads = [];
        savePage.on('download', download => downloads.push(download));
        let world;
        try {
            await savePage.goto(fixtureUrl);
            await waitForReader(savePage);
            world = await extensionWorld(savePage, extensionId);
            await world.evaluate(`(async () => {
                const root = await navigator.storage.getDirectory();
                window.__zipNoteDirectory = await root.getDirectoryHandle('最终包笔记目录', { create: true });
                window.__zipPickerCalls = [];
                // 选择器返回隔离 OPFS 目录，文件写入与回读使用真实浏览器 API。
                document.defaultView.showDirectoryPicker = async function(options) {
                    if (this !== document.defaultView) throw new TypeError('目录选择器接收对象错误');
                    window.__zipPickerCalls.push({ id: options.id, mode: options.mode, active: navigator.userActivation.isActive });
                    return window.__zipNoteDirectory;
                };
                const NativeDate = Date;
                const fixedTime = NativeDate.parse('2026-11-23T12:34:56+08:00');
                window.Date = class extends NativeDate {
                    constructor(...args) { super(...(args.length ? args : [fixedTime])); }
                    static now() { return fixedTime; }
                };
            })()`);
            await savePage.getByRole('button', { name: '阅读设置', exact: true }).click();
            await savePage.locator('#reader-record').click();
            await savePage.locator('#note-title').fill('同目录笔记');
            await savePage.locator('#note-body').fill('## 我的问题\n\n首份问题。\n\n## AI 回答\n\n首份完整中文回答。');
            await savePage.locator('#note-save').click();
            await savePage.waitForFunction(() => document.querySelector('#air-reader-controls').shadowRoot.querySelector('.note-destination').textContent.includes('最终包笔记目录'));
            const listFiles = () => world.evaluate(`(async () => {
                const files = [];
                for await (const [name, handle] of window.__zipNoteDirectory) files.push({ name, content: await (await handle.getFile()).text() });
                return files;
            })()`);
            assert.equal((await listFiles()).length, 0, '选择位置已经写入了文件');
            await savePage.locator('#note-download').click();
            await savePage.waitForFunction(() => document.querySelector('#air-reader-controls').shadowRoot.querySelector('#note-status').textContent.includes('已保存并核对'));
            const first = (await listFiles())[0];
            assert(first.content.includes('首份完整中文回答。'));
            await savePage.locator('#note-body').fill('## 我的问题\n\n第二份问题。\n\n## AI 回答\n\n第二份完整中文回答。');
            await savePage.locator('#note-download').click();
            await savePage.waitForFunction(() => document.querySelector('#air-reader-controls').shadowRoot.querySelector('#note-status').textContent.includes('(2).md'));
            const files = await listFiles();
            assert.equal(files.length, 2);
            assert.equal(files.find(file => file.name === first.name).content, first.content);
            assert(files.some(file => file.name.endsWith('(2).md') && file.content.includes('第二份完整中文回答。')));
            assert.equal(downloads.length, 0);
            const pickerCalls = await world.evaluate('window.__zipPickerCalls');
            assert.deepEqual(pickerCalls, [{ id: 'air-note-directory', mode: 'readwrite', active: true }]);
            report.directoryExport = {
                pickerUsesTestDouble: true, fileIO: '原生隔离 OPFS', pickerCalls,
                browserDownloads: downloads.length,
                files: files.map(file => ({ name: file.name, bytes: Buffer.byteLength(file.content), sha256: createHash('sha256').update(file.content).digest('hex') }))
            };
            await savePage.locator('#note-download').scrollIntoViewIfNeeded();
            await savePage.screenshot({ path: path.join(artifactDir, '最终包目录直写.png') });
        } finally {
            if (world) await world.detach();
            await savePage.close();
        }
    });

    await check('真实 popup 从笔记切换阅读设置再返回，面板互斥且编辑草稿不变', async () => {
        const draft = `${await page.locator('#note-body').inputValue()}\n\n记下重点：先看标题，再回到需要的段落。`;
        await page.locator('#note-body').fill(draft);
        let popup = await openPopup(extensionId, page);
        try {
            await popup.locator('#open-settings').evaluate(button => button.click());
            await page.getByRole('dialog', { name: '纸间阅读', exact: true }).waitFor();
            assert(await page.locator('#note-dialog').isHidden());
            assert.equal(await page.locator('#note-body').inputValue(), draft);
        } finally {
            if (!popup.isClosed()) await popup.close();
        }
        popup = await openPopup(extensionId, page);
        try {
            await popup.locator('#record-note').evaluate(button => button.click());
            await page.getByRole('dialog', { name: '记录问答', exact: true }).waitFor();
            assert(await page.getByRole('dialog', { name: '纸间阅读', exact: true }).isHidden());
            assert.equal(await page.locator('#note-body').inputValue(), draft);
        } finally {
            if (!popup.isClosed()) await popup.close();
        }
    });

    await check('真实对话路径切换恢复原站，再返回时保留编辑草稿与来源', async () => {
        const draft = `${await page.locator('#note-body').inputValue()}\n\n阅读偏好：晚上使用夜读主题。`;
        await page.locator('#note-body').fill(draft);
        await page.evaluate(() => { history.pushState(null, '', '/apps'); document.body.append(document.createElement('span')); });
        await page.waitForFunction(() => !document.documentElement.hasAttribute('data-air-active'));
        assert(await page.getByRole('button', { name: '阅读设置', exact: true }).isHidden());
        await page.evaluate(() => history.pushState(null, '', '/prompts/offline-fixture-next'));
        // 路由观察器由真实 DOM 变化唤醒，不注入扩展监听或虚构响应。
        await page.evaluate(() => document.body.append(document.createElement('span')));
        await page.waitForFunction(() => document.documentElement.hasAttribute('data-air-active'));
        assert(await page.locator('#note-dialog').isVisible());
        assert.equal(await page.locator('#note-body').inputValue(), draft);
        await page.getByRole('button', { name: '关闭记录', exact: true }).click();
        await page.getByRole('button', { name: '阅读设置', exact: true }).click();
        await page.locator('#reader-record').click();
        assert.equal(await page.locator('#note-body').inputValue(), draft);
        assert.equal(await page.locator('#note-answer').inputValue(), '');
        if (!await page.locator('#note-preview').isVisible()) await page.locator('#note-preview').locator('..').locator('summary').click();
        assert.match(await page.locator('#note-preview').inputValue(), /source: "https:\/\/aistudio\.google\.com\/prompts\/offline-fixture"/);
    });

    await check('合成桌面与窄屏扩展面板真实渲染，全部控件可触达', async () => {
        if (await page.locator('#note-preview').isVisible()) await page.locator('#note-preview').locator('..').locator('summary').click();
        await page.locator('#note-dialog').evaluate(element => { element.scrollTop = 0; });
        await page.locator('#note-body').evaluate(element => { element.scrollTop = 0; });
        await page.screenshot({ path: path.join(artifactDir, 'extension-note-desktop.png') });
        await page.setViewportSize({ width: 390, height: 844 });
        assert(await page.locator('#note-answer').isVisible());
        await page.locator('#note-dialog').evaluate(element => { element.scrollTop = 0; });
        await page.screenshot({ path: path.join(artifactDir, 'extension-note-mobile-top.png') });
        await page.locator('#note-download').scrollIntoViewIfNeeded();
        assert(await page.locator('#note-download').isVisible());
        const geometry = await page.locator('#note-dialog').evaluate(element => {
            const rect = element.getBoundingClientRect();
            return { left: rect.left, right: rect.right, width: rect.width, scrollWidth: element.scrollWidth, clientWidth: element.clientWidth };
        });
        assert(geometry.left >= 0 && geometry.right <= 390, JSON.stringify(geometry));
        assert(geometry.scrollWidth <= geometry.clientWidth, JSON.stringify(geometry));
        await page.screenshot({ path: path.join(artifactDir, 'extension-note-mobile.png') });
        report.mobilePanel = geometry;
    });

    await check('最终ZIP真实扩展经popup记录并下载多行表格，列表粗体引用和行内公式保留原列', async () => {
        const tablePage = await context.newPage();
        try {
            await tablePage.goto(fixtureUrl);
            await waitForReader(tablePage);
            await tablePage.locator('.model .turn-content').evaluate(content => {
                const node = (tag, text = '', attrs = {}) => {
                    const result = document.createElement(tag);
                    result.textContent = text;
                    for (const [key, value] of Object.entries(attrs)) result.setAttribute(key, value);
                    return result;
                };
                const wrap = child => {
                    const result = node('ms-cmark-node');
                    result.append(child);
                    return result;
                };
                const table = node('table');
                const header = node('tr');
                header.append(...['项目', '条目', '引用', '公式'].map(text => wrap(node('th', text))));
                const listCell = node('td');
                const list = node('ul');
                const first = node('li');
                first.append(wrap(node('strong', '扩展表格唯一重点')), node('br'), '首项续行唯一说明');
                list.append(wrap(first), wrap(node('li', '扩展表格唯一次项')));
                listCell.append(wrap(list));
                const reference = node('td', '[');
                reference.append(wrap(node('a', '扩展表格唯一引用', { href: 'https://example.org/zip-table?lang=zh&item=1' })), ']');
                const formulaCell = node('td', '公式首行唯一前缀');
                const formula = node('ms-katex', '', { class: 'inline' });
                const pre = node('pre');
                const code = node('code', '', { class: 'rendered' });
                const katex = node('span', '', { class: 'katex' });
                const math = node('math', '', { hidden: '' });
                const semantics = node('semantics');
                semantics.append(node('annotation', 'u + v = w', { encoding: 'application/x-tex' }));
                math.append(semantics);
                katex.append(node('span', '扩展公式视觉层不可导出', { class: 'katex-html' }), math);
                code.append(katex);
                pre.append(code);
                formula.append(pre);
                formulaCell.append(node('br'), wrap(formula));
                const row = node('tr');
                row.append(...[node('td', '扩展表格唯一维度'), listCell, reference, formulaCell].map(wrap));
                table.append(wrap(header), wrap(row));
                const chunk = node('ms-text-chunk');
                chunk.append(wrap(table));
                content.replaceChildren(chunk);
                if (header.cells.length !== 0 || row.cells.length !== 0) throw new Error('最终扩展多行表格场景必须覆盖组件包装');
            });
            const popup = await openPopup(extensionId, tablePage);
            try {
                await popup.locator('#record-note').evaluate(button => button.click());
                await tablePage.getByRole('dialog', { name: '记录问答', exact: true }).waitFor();
            } finally {
                if (!popup.isClosed()) await popup.close();
            }
            assert(await tablePage.locator('#note-error').isHidden(), await tablePage.locator('#note-error').textContent());
            assert(await tablePage.locator('#note-warning').isHidden(), '普通表内列表或行内公式触发了复杂表格警告');
            const pending = tablePage.waitForEvent('download');
            await tablePage.locator('#note-download').click();
            const download = await pending;
            const destination = path.join(scratch, 'downloads', 'extension-multiline-table.md');
            await download.saveAs(destination);
            assert.equal(await download.failure(), null);
            const bytes = await readFile(destination);
            const saved = new TextDecoder('utf-8', { fatal: true }).decode(bytes);
            assert(!/第\s*1\s*行|第\s*1\s*列/.test(saved), '最终扩展把普通表格展开为逐行记录');
            assert(!saved.includes('扩展公式视觉层不可导出'));
            for (const text of ['扩展表格唯一维度', '扩展表格唯一重点', '首项续行唯一说明', '扩展表格唯一次项', '扩展表格唯一引用', '公式首行唯一前缀', 'u + v = w']) {
                assert.equal(saved.split(text).length - 1, 1, text + '在真实下载中被遗漏或重复');
            }
            const tables = unified().use(remarkParse).use(remarkGfm).use(remarkMath).parse(saved).children.filter(node => node.type === 'table');
            assert.equal(tables.length, 1);
            assert.equal(tables[0].children.length, 2);
            for (const row of tables[0].children) assert.equal(row.children.length, 4, '最终扩展下载改变了表格列数');
            const descendants = node => [node, ...(node.children || []).flatMap(descendants)];
            const data = tables[0].children[1].children.map(descendants);
            assert.deepEqual(tables[0].children[0].children.map(cell => cell.children[0].value), ['项目', '条目', '引用', '公式']);
            const listText = data[1].filter(node => node.type === 'text').map(node => node.value).join('');
            assert.match(listText, /•\s*扩展表格唯一重点/);
            assert.match(listText, /•\s*扩展表格唯一次项/);
            assert.equal(data[1].filter(node => node.type === 'strong').length, 1);
            assert(data[1].filter(node => node.type === 'html' && node.value === '<br>').length >= 2, '列表和续行没有保留单元格换行');
            const links = data[2].filter(node => node.type === 'link');
            assert.equal(links.length, 1);
            assert.equal(links[0].url, 'https://example.org/zip-table?lang=zh&item=1');
            assert.equal(links[0].children[0].value, '扩展表格唯一引用');
            assert.deepEqual(data[3].filter(node => node.type === 'inlineMath').map(node => node.value), ['u + v = w']);
            assert(data[3].some(node => node.type === 'html' && node.value === '<br>'));
            assert.deepEqual(await tablePage.evaluate(() => window.__airCspViolations), []);
            report.multilineTable = { rows: 2, columns: 4, listAndBreaksMatch: true, inlineMath: 'u + v = w', bytes: bytes.length };
        } finally {
            await tablePage.close();
        }
    });

    await check('严格 CSP 零违规，扩展无未捕获异常，Google 与其它外网请求为零', async () => {
        assert.deepEqual(await page.evaluate(() => window.__airCspViolations), []);
        assert.deepEqual(report.errors, []);
        assert.deepEqual(report.externalRequests, []);
        assert(report.fixtureRequests.length >= 2);
        assert.equal(await inspectExtension(), extensionId);
    });
    report.passed = true;
} catch (error) {
    report.passed = false;
    report.failure = error.stack;
    console.error(error);
    process.exitCode = 1;
} finally {
    let browserClosed = !context;
    if (context) {
        try { await context.close(); browserClosed = true; }
        catch (error) { report.cleanup.closeError = error.message; console.error(error); process.exitCode = 1; }
    }
    try {
        assert(browserClosed, '浏览器关闭失败，保留本轮临时目录');
        const actualWorkspace = await realpath(workspace);
        const actualScratch = await realpath(scratch);
        const relative = path.relative(actualWorkspace, actualScratch);
        assert(!relative.startsWith('..') && !path.isAbsolute(relative) && path.dirname(relative) === '.'
            && path.basename(actualScratch).startsWith('.extension-test-'), '临时目录必须在工作区内且属于本次验证');
        await rm(actualScratch, { recursive: true });
        report.cleanup.removed = !existsSync(actualScratch);
    } catch (error) {
        report.cleanup.error = error.message;
        console.error(`临时目录保留：${scratch}；${error.message}`);
        process.exitCode = 1;
    }
    const rendered = JSON.stringify(report, null, 2) + '\n';
    await writeFile(path.join(artifactDir, 'extension.json'), rendered, 'utf8');
    if (!report.passed) await writeFile(path.join(artifactDir, `extension-failure-${Date.now()}.json`), rendered, 'utf8');
    console.log('验证记录：artifacts/extension.json');
}
