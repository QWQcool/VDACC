import { expect, test } from 'bun:test';
import { join } from 'node:path';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';

for (const command of ['probe', 'get']) {
  test(`Skill ${command} 明确拒绝未内置的平台，不误送 B站`, async () => {
    for (const url of ['https://y.qq.com/n/ryqq/songDetail/abc', 'https://www.kuwo.cn/play_detail/123',
      'https://www.kugou.com/song/abc.html', 'https://example.invalid/media.mp4']) {
      const proc = Bun.spawn([process.execPath, join(import.meta.dir, '../src/skill_cli.ts'), command, '--format', 'best', url],
        { stdout: 'pipe', stderr: 'pipe' });
      const data = JSON.parse(await new Response(proc.stdout).text());
      expect(await proc.exited).toBe(1);
      expect(data.schema).toBe(2); expect(data.ok).toBe(false);
      expect(data.error.code).toBe('unsupported_url');
      expect(data.error.message).not.toContain('BV');
    }
  });
}

test('独立包、完整版和批量 JSON 对齐纯歌词交付，翻译缺失不误收遗留文件', () => {
  const dir = mkdtempSync(join(tmpdir(), 'vdacc-cli-files-'));
  const fixture = join(dir, 'fixture.js');
  try {
    writeFileSync(fixture, `
      globalThis.fetch = async input => {
        const url = new URL(input);
        const songs = [{ id: 123456, name: 'Song', artists: [{ name: 'Artist' }] }, { id: 123457, name: 'Other' }];
        if (url.pathname === '/api/album/555555') return Response.json({ album: { songs } });
        if (url.pathname === '/api/song/detail/') {
          return Response.json({ songs: songs.filter(s => String(s.id) === url.searchParams.get('id')) });
        }
        if (url.pathname === '/api/song/lyric') return Response.json(
          url.searchParams.get('id') === '123456' ? { lrc: { lyric: 'text' } } : {}
        );
        throw new Error('unexpected ' + url.pathname);
      };
    `);
    writeFileSync(join(dir, 'Artist - Song.zh.lrc'), 'old translation');
    function run(entry: string, args: string[], code = 0) {
      const result = Bun.spawnSync([
        process.execPath, '--preload', fixture, join(import.meta.dir, '../src', entry), 'get',
        ...args, '--lyrics', '--lyrics-translate', '-o', '.',
      ], {
        cwd: dir, env: { ...process.env, LOCALAPPDATA: join(dir, 'local'), VDL_AUTH_DIR: join(dir, 'auth') },
      });
      expect(result.exitCode, result.stderr.toString() + result.stdout.toString()).toBe(code);
      return JSON.parse(result.stdout.toString());
    }
    const song = 'https://music.163.com/song?id=123456';
    const skill = run('skill_cli.ts', [song]);
    const full = run('cli.ts', [song, '--json']);
    expect(full.artifacts).toEqual(skill.artifacts);
    expect(full.artifacts).toMatchObject([
      { kind: 'lyrics', platform: 'netease', sourceId: '123456', status: 'saved',
        requestedFormat: null, actualFormat: null, path: join(dir, 'Artist - Song.lrc'), bytes: 5, ext: 'lrc' },
      { kind: 'lyrics_translation', status: 'missing', path: null, bytes: null, reason: '这首歌没有翻译歌词' },
    ]);
    const batch = run('cli.ts', ['https://music.163.com/album?id=555555', '--album', '--json'], 1);
    expect(batch.ok).toBe(false);
    expect(batch.artifacts).toEqual(full.artifacts);
    expect(batch.tracks[1].error.code).toBe('no_lyrics');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
