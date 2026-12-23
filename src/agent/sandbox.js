'use strict';

// 路径沙箱 —— 工具层所有路径参数都必须落在本仓库内。
//
// 【为什么这一层是必须的，不是可选加固】
// 工具层一旦开放给模型，「传一个路径」就等价于「读一个文件」。本项目的前提是
// 独立参赛、不得读取其他项目文件与学校涉密资源 —— 靠提示词自觉是约束不住的，
// 必须由代码强制。因此：
//
//   1. 只接受仓库内的路径，相对路径按仓库根解析，绝对路径必须已在仓库内；
//   2. 解析符号链接后再查一次，防止用链接跳出仓库；
//   3. 显式拒绝 .git（与审查无关，且不该被工具读写）。
//
// 换句话说：本文件是「不读仓库外」这条约束的可执行形式。
// 若日后要支持仓库外路径（例如评审指定的工程目录），必须改成显式白名单，
// 而不是把这里放宽成「任意路径」。

const fs = require('fs');
const path = require('path');

const REPO = path.resolve(__dirname, '..', '..');

class SandboxError extends Error {
  constructor(code, message, hint) {
    super(message);
    this.name = 'SandboxError';
    this.code = code;
    this.hint = hint || null;
  }
}

function normForCompare(p) {
  const s = path.resolve(p);
  // Windows 路径大小写不敏感，且 realpath 可能改写盘符大小写，比较前统一小写。
  return process.platform === 'win32' ? s.toLowerCase() : s;
}

function insideRepo(p) {
  const a = normForCompare(p);
  const b = normForCompare(REPO);
  return a === b || a.startsWith(b + path.sep);
}

// 取「尽可能真实」的路径：目标不存在时，向上找到第一个存在的祖先取其真实路径，
// 再把剩余的未存在片段拼回去。这样即便目标尚待创建（如导出的 topology.json），
// 也能识别出「父目录其实是链接到仓库外的」。
function realpathish(p) {
  let cur = p;
  const tail = [];
  for (let i = 0; i < 64; i++) {
    try {
      const real = fs.realpathSync(cur);
      return tail.length ? path.join(real, ...tail.reverse()) : real;
    } catch (e) {
      const parent = path.dirname(cur);
      if (parent === cur) return p;
      tail.push(path.basename(cur));
      cur = parent;
    }
  }
  return p;
}

function repoRelative(p) {
  const rel = path.relative(REPO, p);
  if (!rel) return '.';
  return rel.split(path.sep).join('/');
}

// opts: { mustExist, mustBeDir, mustBeFile }
function resolveInRepo(input, opts) {
  const o = opts || {};

  if (typeof input !== 'string' || !input.trim()) {
    throw new SandboxError('invalid_path', '路径必须是非空字符串');
  }
  if (input.includes('\0')) {
    throw new SandboxError('invalid_path', '路径包含非法字符');
  }

  const abs = path.isAbsolute(input) ? path.resolve(input) : path.resolve(REPO, input);

  if (!insideRepo(abs)) {
    throw new SandboxError(
      'path_outside_repo',
      `路径不在仓库内：${input}`,
      `工具层只允许访问本仓库（${REPO}）内的路径，这是「不读取其他项目文件」约束的强制实现。`
    );
  }

  const real = realpathish(abs);
  if (!insideRepo(real)) {
    throw new SandboxError(
      'path_outside_repo',
      `路径经符号链接解析后指向仓库外：${input}`,
      '请改用仓库内的真实路径，不要通过链接跳转。'
    );
  }

  const rel = repoRelative(abs);
  const first = rel.split('/')[0];
  if (first === '.git') {
    throw new SandboxError('path_outside_repo', '不允许访问 .git 目录');
  }

  if (o.mustExist && !fs.existsSync(abs)) {
    throw new SandboxError('not_found', `路径不存在：${rel}`);
  }
  if (o.mustBeDir && fs.existsSync(abs) && !fs.statSync(abs).isDirectory()) {
    throw new SandboxError('invalid_path', `不是目录：${rel}`);
  }
  if (o.mustBeFile && fs.existsSync(abs) && !fs.statSync(abs).isFile()) {
    throw new SandboxError('invalid_path', `不是文件：${rel}`);
  }

  return abs;
}

module.exports = { REPO, SandboxError, resolveInRepo, repoRelative, insideRepo, realpathish };
