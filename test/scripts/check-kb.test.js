const { staleArticles } = require('../../scripts/check-kb-freshness');
const { missingUiNames } = require('../../scripts/check-kb-ui-names');

describe('help article checks', () => {
  const article = { file: 'a.md', markdown: '---\nstatus: supported\ncovers: [src/a.ts, src/b.ts]\n---\n# A\n\nPress **Sync now**.' };

  it('names an article whose code changed, unless the article changed too', () => {
    expect(staleArticles(['src/b.ts'], [article])).toEqual([{ file: 'a.md', hits: ['src/b.ts'] }]);
    expect(staleArticles(['src/b.ts', 'kb/a.md'], [article])).toEqual([]);
    expect(staleArticles(['src/c.ts'], [article])).toEqual([]);
  });

  it('finds a button name that the web app no longer has', () => {
    expect(missingUiNames('<Button>\n  Sync now\n</Button>', [article])).toEqual([]);
    expect(missingUiNames('<Button>Refresh</Button>', [article])).toEqual([{ file: 'a.md', name: 'Sync now' }]);
  });
});
