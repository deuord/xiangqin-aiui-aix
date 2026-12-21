#!/usr/bin/env node
// 无第三方依赖的工程自检：清单 / .ink 结构 / 脚本语法 / 相对导入 / 麦克风权限。
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';

const ROOT = path.resolve(import.meta.dirname, '..');
const errors = [];
const notes = [];
const seen = new Set();

function fail(message) {
  errors.push(message);
}

function read(rel) {
  try {
    return fs.readFileSync(path.join(ROOT, rel), 'utf8');
  } catch (error) {
    fail('读不到 ' + rel + '：' + error.message);
    return '';
  }
}

function checkJs(file, code) {
  const tmp = path.join(os.tmpdir(), 'xq-validate-' + process.pid + '-' + Math.random().toString(16).slice(2) + '.mjs');
  fs.writeFileSync(tmp, code, 'utf8');
  try {
    const result = spawnSync(process.execPath, ['--check', tmp], { encoding: 'utf8' });
    if (result.status !== 0) {
      fail(file + ' 语法错误：\n' + (result.stderr || result.stdout).trim());
      return false;
    }
    return true;
  } finally {
    fs.rmSync(tmp, { force: true });
  }
}

function resolveLocal(fromFile, spec) {
  const base = path.resolve(path.dirname(path.join(ROOT, fromFile)), spec);
  for (const candidate of [base, base + '.js', base + '.mjs', path.join(base, 'index.js')]) {
    if (fs.existsSync(candidate) && fs.statSync(candidate).isFile()) return candidate;
  }
  return null;
}

function scanModule(fromFile, code, label) {
  const specs = [];
  const fromRe = /\bfrom\s*['"]([^'"]+)['"]/g;
  const bareRe = /\bimport\s*['"]([^'"]+)['"]/g;
  let match;
  while ((match = fromRe.exec(code))) specs.push(match[1]);
  while ((match = bareRe.exec(code))) specs.push(match[1]);
  for (const spec of specs) {
    if (!spec.startsWith('.')) continue; // 'wx' 是 AIUI 平台模块
    const absolute = resolveLocal(fromFile, spec);
    if (!absolute) {
      fail(label + ' 导入不存在：' + spec);
      continue;
    }
    if (seen.has(absolute)) continue;
    seen.add(absolute);
    const rel = path.relative(ROOT, absolute);
    if (!/\.(?:m?js)$/.test(absolute)) continue;
    const child = fs.readFileSync(absolute, 'utf8');
    if (checkJs(rel, child)) scanModule(rel, child, rel);
  }
  return specs.length;
}

const appRaw = read('app.json');
let app = null;
try {
  app = JSON.parse(appRaw);
} catch (error) {
  fail('app.json 不是合法 JSON：' + error.message);
}
if (app) {
  if (typeof app.agentName !== 'string' || !app.agentName.trim()) fail('app.json 缺少 agentName');
  if (!Array.isArray(app.pages) || app.pages.length === 0) fail('app.json 缺少 pages');
  notes.push('agentName=' + app.agentName + '，pages=' + JSON.stringify(app.pages) + '，permissions=' + JSON.stringify(app.permissions || []));
}

const pages = Array.isArray(app?.pages) ? app.pages : [];
for (const page of pages) {
  const file = page.replace(/\.ink$/, '') + '.ink';
  const raw = read(file);
  if (!raw) continue;
  const defMatch = raw.match(/<script[^>]*\btype=["']application\/json["'][^>]*\bdef\b[^>]*>([\s\S]*?)<\/script>/)
    || raw.match(/<script[^>]*\bdef\b[^>]*>([\s\S]*?)<\/script>/);
  if (defMatch) {
    try {
      JSON.parse(defMatch[1]);
    } catch (error) {
      fail(file + ' 的 def JSON 不合法：' + error.message);
    }
  }
  const setupMatch = raw.match(/<script\s+setup>([\s\S]*?)<\/script>/);
  if (!setupMatch) {
    fail(file + ' 缺少 <script setup>');
    continue;
  }
  if (!/<page[\s>]/.test(raw)) fail(file + ' 缺少 <page> 模板');
  if (!/<style[\s>]/.test(raw)) fail(file + ' 缺少 <style> 样式');
  checkJs(file + ' [setup]', setupMatch[1]);
  scanModule(file, setupMatch[1], file);
  if (/getUserMedia\s*\(/.test(raw) && !(app?.permissions || []).includes('RECORD_AUDIO')) {
    fail(file + ' 使用了 getUserMedia，但 app.json.permissions 未声明 RECORD_AUDIO');
  }
  notes.push(file + ' 结构完整（def JSON / setup / page / style）');
}

if (!fs.existsSync(path.join(ROOT, 'AGENTS.md'))) fail('缺少 AGENTS.md（智能体身份与调起说明）');
if (!fs.existsSync(path.join(ROOT, 'app.wxss'))) fail('缺少 app.wxss');
if (!seen.has(path.join(ROOT, 'app.js'))) {
  const appJs = read('app.js');
  if (appJs) checkJs('app.js', appJs);
  seen.add(path.join(ROOT, 'app.js'));
}

if (errors.length) {
  console.error('validate: ' + errors.length + ' 个问题');
  for (const message of errors) console.error('  ✗ ' + message);
  process.exit(1);
}
console.log('validate: 0 个问题');
for (const note of notes) console.log('  ✓ ' + note);
console.log('  ✓ 相对导入全部可解析（检查 ' + seen.size + ' 个脚本）；麦克风权限声明与调用一致');
