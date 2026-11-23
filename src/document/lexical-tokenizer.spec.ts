import { describe, expect, it } from 'vitest';
import {
  analyzeLexical,
  buildTsQuery,
  extractExactTokens,
  normalizeText,
  tokenize,
} from './lexical-tokenizer.js';

describe('lexical-tokenizer', () => {
  it('归一化全角字符与大小写，保证入库/查询口径一致', () => {
    expect(normalizeText('  ＲＥＱ－２０２６－００１  的   需求 ')).toBe(
      'req-2026-001 的 需求',
    );
  });

  it('中文按 bigram 切分，英文/数字保留完整 token', () => {
    const tokens = tokenize('在线问卷系统 v2 支持导出');

    expect(tokens).toContain('在线');
    expect(tokens).toContain('问卷');
    expect(tokens).toContain('v2');
    expect(tokens).toContain('导出');
    // 不应把整句当成一个 token。
    expect(tokens).not.toContain('在线问卷系统');
  });

  it('提取带数字的完整编号并统一大写', () => {
    expect(
      extractExactTokens('请查询 req-20240415-002 与 E-1001，user-service 不算编号'),
    ).toEqual(['REQ-20240415-002', 'E-1001']);
  });

  it('生成受控 OR 查询；无有效 token 时返回 null', () => {
    // "与" 属于单字停用词，会被过滤掉。
    expect(buildTsQuery('登录 与 权限')).toBe('登录 | 权限');
    expect(buildTsQuery('   ')).toBeNull();
  });

  it('analyzeLexical 输出可入库的字段与版本号', () => {
    const analysis = analyzeLexical('需求 REQ-2026-001：支持登录');

    expect(analysis.lexicalText).toContain('需求');
    expect(analysis.exactTokens).toEqual(['REQ-2026-001']);
    expect(analysis.version).toBe('zh-bigram-v1');
  });
});
