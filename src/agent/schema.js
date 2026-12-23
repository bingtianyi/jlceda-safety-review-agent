'use strict';

// 工具入参校验器 —— JSON Schema 的一个最小子集，零依赖。
//
// 【为什么不用 ajv】
// 评审 clone 下来应当不需要 npm install 就能跑（与 src/llm/provider.js 同一原则）。
// 工具层的 schema 只用到 object / array / 标量 / enum / 边界这几样，自己实现更省事，
// 也让「哪些关键字被支持」这件事在代码里一目了然 —— 校验器不认识的关键字会被忽略，
// 因此 schema 里不要写本文件未实现的关键字（如 oneOf、$ref、format），
// 否则会误以为生效。
//
// 【为什么 additionalProperties 一律 false】
// 工具层是模型与本地代码之间的边界。参数越界最危险的形式不是类型错，
// 而是模型「顺手多传一个字段」—— 比如给 review_board 传个 shell: true。
// 因此所有工具 schema 都必须是封闭的：未声明的参数直接拒绝，而不是忽略。
// 忽略会让模型以为自己的参数生效了，实际没有。

const TYPE_CHECKS = {
  string: (v) => typeof v === 'string',
  number: (v) => typeof v === 'number' && Number.isFinite(v),
  integer: (v) => typeof v === 'number' && Number.isInteger(v),
  boolean: (v) => typeof v === 'boolean',
  null: (v) => v === null,
  array: (v) => Array.isArray(v),
  object: (v) => v !== null && typeof v === 'object' && !Array.isArray(v),
};

function isPlainObject(v) {
  return TYPE_CHECKS.object(v);
}

function describeType(v) {
  if (v === null) return 'null';
  if (Array.isArray(v)) return 'array';
  if (typeof v === 'number') return Number.isInteger(v) ? 'integer' : 'number';
  return typeof v;
}

function matchesType(expected, v) {
  if (!Object.prototype.hasOwnProperty.call(TYPE_CHECKS, expected)) {
    // 未知类型不拦：schema 写错类型名不该让所有调用失败，但会在测试里被断言到。
    return true;
  }
  return TYPE_CHECKS[expected](v);
}

// 返回错误列表，空数组表示通过。每项 {path, message}，path 形如 $.caseDir / $.rules[0]。
function validate(schema, value, at) {
  const where = at || '$';
  const errors = [];
  if (!isPlainObject(schema)) return errors;

  if (schema.type !== undefined) {
    const expected = Array.isArray(schema.type) ? schema.type : [schema.type];
    if (!expected.some((t) => matchesType(t, value))) {
      errors.push({
        path: where,
        message: `类型应为 ${expected.join(' | ')}，实际为 ${describeType(value)}`,
      });
      // 类型不对时不再往下查：后面的边界检查会基于错误的前提产生噪音。
      return errors;
    }
  }

  if (schema.const !== undefined && value !== schema.const) {
    errors.push({
      path: where,
      message: `必须等于 ${JSON.stringify(schema.const)}，实际为 ${JSON.stringify(value)}`,
    });
  }

  if (Array.isArray(schema.enum) && !schema.enum.includes(value)) {
    errors.push({
      path: where,
      message: `取值必须是 ${schema.enum.map((e) => JSON.stringify(e)).join(' / ')} 之一，实际为 ${JSON.stringify(value)}`,
    });
  }

  if (typeof value === 'string') {
    if (typeof schema.minLength === 'number' && value.length < schema.minLength) {
      errors.push({ path: where, message: `长度不得小于 ${schema.minLength}` });
    }
    if (typeof schema.maxLength === 'number' && value.length > schema.maxLength) {
      errors.push({ path: where, message: `长度不得大于 ${schema.maxLength}` });
    }
    if (typeof schema.pattern === 'string' && !new RegExp(schema.pattern).test(value)) {
      errors.push({ path: where, message: `必须匹配 ${schema.pattern}` });
    }
  }

  if (typeof value === 'number') {
    if (typeof schema.minimum === 'number' && value < schema.minimum) {
      errors.push({ path: where, message: `不得小于 ${schema.minimum}` });
    }
    if (typeof schema.maximum === 'number' && value > schema.maximum) {
      errors.push({ path: where, message: `不得大于 ${schema.maximum}` });
    }
  }

  if (Array.isArray(value)) {
    if (typeof schema.minItems === 'number' && value.length < schema.minItems) {
      errors.push({ path: where, message: `至少需要 ${schema.minItems} 项` });
    }
    if (typeof schema.maxItems === 'number' && value.length > schema.maxItems) {
      errors.push({ path: where, message: `最多允许 ${schema.maxItems} 项` });
    }
    if (schema.items) {
      for (let i = 0; i < value.length; i++) {
        errors.push(...validate(schema.items, value[i], `${where}[${i}]`));
      }
    }
  }

  if (isPlainObject(value)) {
    for (const key of schema.required || []) {
      if (!Object.prototype.hasOwnProperty.call(value, key) || value[key] === undefined) {
        errors.push({ path: `${where}.${key}`, message: '缺少必填参数' });
      }
    }
    const props = isPlainObject(schema.properties) ? schema.properties : {};
    for (const [key, sub] of Object.entries(props)) {
      if (!Object.prototype.hasOwnProperty.call(value, key)) continue;
      if (value[key] === undefined) continue;
      errors.push(...validate(sub, value[key], `${where}.${key}`));
    }
    if (schema.additionalProperties === false) {
      for (const key of Object.keys(value)) {
        if (Object.prototype.hasOwnProperty.call(props, key)) continue;
        const known = Object.keys(props);
        errors.push({
          path: `${where}.${key}`,
          message:
            `未声明的参数，工具层不接受（可用参数：${known.length ? known.join(', ') : '无'}）`,
        });
      }
    }
  }

  return errors;
}

module.exports = { validate, describeType, isPlainObject };
