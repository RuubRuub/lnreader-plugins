import { fetchApi } from '@libs/fetch';
import { Plugin } from '@/types/plugin';
import { Filters, FilterTypes } from '@libs/filterInputs';
import { CheerioAPI, load as loadCheerio } from 'cheerio';
import { defaultCover } from '@libs/defaultCover';
import { NovelStatus } from '@libs/novelStatus';

// The site can sit behind a Cloudflare managed challenge. Opening the
// source in the app's WebView solves it once; the cf_clearance cookie is then
// shared with fetchApi. The cookie is only accepted together with the
// WebView's User-Agent, so no custom User-Agent header is sent here.
const CHALLENGE_TITLES = [
  'just a moment...',
  'attention required! | cloudflare',
  'un instant...',
];

class HelioScansPlugin implements Plugin.PluginBase {
  // Formerly Helio Scans (helioscans.com). The id stays the same because the
  // app links library entries to it.
  id = 'helioscans';
  name = 'Helheim Scans';
  icon = 'src/en/helioscans/icon.png';
  site = 'https://helheimscans.net';
  version = '2.1.0';

  private async getCheerio(url: string): Promise<CheerioAPI> {
    const res = await fetchApi(url);
    const body = await res.text();
    const $ = loadCheerio(body);
    const title = $('title').text().trim().toLowerCase();
    if (
      CHALLENGE_TITLES.includes(title) ||
      (!res.ok && body.includes('cf-chl'))
    ) {
      throw new Error('Cloudflare challenge, please open in webview');
    }
    if (!res.ok) {
      throw new Error(
        'Could not reach site (' + res.status + ') try to open in webview.',
      );
    }
    return $;
  }

  private async getJson<T>(url: string): Promise<T> {
    const res = await fetchApi(url);
    const body = await res.text();
    try {
      if (res.ok) return JSON.parse(body) as T;
    } catch {
      // Not JSON: most likely a Cloudflare challenge page, reported below.
    }
    throw new Error(
      'Could not load data (' + res.status + '), try to open in webview.',
    );
  }

  // The server has no filter for paused or dropped, so status is applied here.
  // All pages are fetched at once: a page left empty by the status filter would
  // make the app stop paging.
  private async fetchSeries(
    query = '',
    status = '',
  ): Promise<Plugin.NovelItem[]> {
    const novels: Plugin.NovelItem[] = [];
    let offset = 0;
    let hasMore = true;
    while (hasMore) {
      const data = await this.getJson<{
        html: string;
        has_more: boolean;
        next_offset?: number;
      }>(this.site + '/?_ajax=search' + query + '&offset=' + offset);
      const $ = loadCheerio(data.html);
      const cards = $('a[data-type]');
      cards.each((_, el) => {
        const card = $(el);
        if (card.attr('data-type') !== 'novel') return;
        if (status && card.attr('data-status') !== status) return;
        const href = card.attr('href');
        const name = card.find('h2').text().trim();
        if (!href || !name) return;
        novels.push({
          name,
          // helioscans.com path format, so saved novels are recognized.
          path: '/series' + href + '/',
          cover: card.find('img').attr('data-src') || defaultCover,
        });
      });
      const next = data.next_offset ?? offset + cards.length;
      // shortcut: stops at offset 1000 (site has 68 novels) in case the server
      // keeps repeating pages, raise it if the site ever lists more.
      hasMore = data.has_more && next > offset && next < 1000;
      offset = next;
    }
    return novels;
  }

  // The site's "Recently Updated" list, newest chapter first. It cannot be
  // filtered, and pages past the end are empty, which stops the app's paging.
  // The home page widget (?_ajax=recent-chapters) has the same list, but goes
  // blank if the user hides it in the WebView.
  private async fetchLatest(pageNo: number): Promise<Plugin.NovelItem[]> {
    const $ = await this.getCheerio(
      this.site + '/recently-updated?page=' + pageNo,
    );
    if (!$('#recent-updated-section').length) {
      throw new Error('Latest list not found, try to open in webview.');
    }
    const novels: Plugin.NovelItem[] = [];
    $('.rc-card').each((_, el) => {
      const card = $(el);
      const link = card.find('a.rc-title-link');
      const href = link.attr('href');
      const name = link.text().trim();
      if (!href || !name) return;
      novels.push({
        name,
        // Same path format as fetchSeries, so saved novels are recognized.
        path: '/series' + href + '/',
        cover: card.find('.rc-cover img').attr('data-src') || defaultCover,
      });
    });
    return novels;
  }

  async popularNovels(
    pageNo: number,
    {
      showLatestNovels,
      filters,
    }: Plugin.PopularNovelsOptions<typeof this.filters>,
  ): Promise<Plugin.NovelItem[]> {
    if (showLatestNovels) return this.fetchLatest(pageNo);
    if (pageNo > 1) return [];
    const genre = filters?.genre?.value || '';
    return this.fetchSeries(
      genre ? '&tag[]=' + encodeURIComponent(genre) : '',
      filters?.status?.value || '',
    );
  }

  async searchNovels(
    searchTerm: string,
    pageNo: number,
  ): Promise<Plugin.NovelItem[]> {
    if (pageNo > 1) return [];
    return this.fetchSeries('&q=' + encodeURIComponent(searchTerm.trim()));
  }

  async parseNovel(novelPath: string): Promise<Plugin.SourceNovel> {
    const $ = await this.getCheerio(this.resolveUrl(novelPath));

    const novel: Plugin.SourceNovel = {
      path: novelPath,
      name: $('h1').first().text().trim() || 'Untitled',
      cover: $('meta[property="og:image"]').attr('content') || defaultCover,
    };

    novel.summary = $('#series-desc').text().trim();

    novel.genres = $('.l2-tagline a')
      .map((_, el) => $(el).text().trim())
      .get()
      .join(',');

    // "By N/A, N/A" (author, artist)
    const author = $('.l2-by')
      .text()
      .trim()
      .replace(/^By\s+/, '')
      .split(',')[0]
      .trim();
    if (author && author !== 'N/A') novel.author = author;
    // "Novel · Fantasy · Ongoing"
    novel.status = this.parseStatus(
      $('.l2-meta span').first().text().split('·').pop()!.trim(),
    );

    const list = $('#chapters-list');
    const seriesUid = list.attr('data-series-uid');
    const seriesSlug = list.attr('data-series-slug');
    if (!seriesUid || !seriesSlug) {
      throw new Error('Chapter list not found, try to open in webview.');
    }
    const data = await this.getJson<{ success: boolean; rows_html: string }>(
      this.site +
        '/?_chapters_html=1&series_uid=' +
        encodeURIComponent(seriesUid) +
        '&series_slug=' +
        encodeURIComponent(seriesSlug),
    );
    if (!data.success) throw new Error('Could not load the chapter list.');

    // Chapters are listed newest first. Locked chapters can only be read after
    // buying them, so they are left out.
    const $rows = loadCheerio(data.rows_html);
    const chapters: Plugin.ChapterItem[] = [];
    $rows('.chapter-row[data-ch-uid]').each((_, el) => {
      const row = $rows(el);
      if (row.attr('data-ch-locked') === '1') return;
      const name = (row.attr('data-ch-label') || '').trim();
      const numberMatch = name.match(/(\d+(?:\.\d+)?)/);
      const date = Number(row.attr('data-ch-date'));
      chapters.push({
        name,
        // helioscans.com path format. The site redirects it to the new URL;
        // keeping it preserves read progress and downloads in the app.
        path: `/chapter/${seriesUid}-${row.attr('data-ch-uid')}/`,
        releaseTime: date
          ? new Date(date * 1000).toISOString().slice(0, 10)
          : null,
        chapterNumber: numberMatch ? parseFloat(numberMatch[1]) : undefined,
      });
    });
    novel.chapters = chapters.reverse();

    return novel;
  }

  private parseStatus(status: string): string {
    switch (status.toLowerCase()) {
      case 'ongoing':
        return NovelStatus.Ongoing;
      case 'completed':
        return NovelStatus.Completed;
      case 'paused':
      case 'hiatus':
        return NovelStatus.OnHiatus;
      case 'dropped':
        return NovelStatus.Cancelled;
      default:
        return NovelStatus.Unknown;
    }
  }

  async parseChapter(chapterPath: string): Promise<string> {
    const $ = await this.getCheerio(this.site + chapterPath);
    const content = $('#strip-reader .prose-note');
    if (!content.length) {
      if ($('body').text().toLowerCase().includes('this chapter is locked')) {
        throw new Error('This is a paid chapter.');
      }
      throw new Error('Chapter content not found, try to open in webview.');
    }

    // Lazy loaded images keep the real URL in data-src.
    content.find('img[data-src]').each((_, el) => {
      const img = $(el);
      img.attr('src', img.attr('data-src')!);
    });
    content.find('script, style').remove();
    return content
      .map((_, el) => $(el).html() || '')
      .get()
      .join('');
  }

  // The site has no /series/<slug>/ pages, novels are at /<slug>.
  resolveUrl = (path: string) =>
    this.site + path.replace(/^\/series\/([^/]+)\/?$/, '/$1');

  filters = {
    genre: {
      label: 'Genre',
      value: '',
      options: [
        { label: 'All', value: '' },
        { label: 'Academy', value: 'academy' },
        { label: 'Action', value: 'action' },
        { label: 'Adventure', value: 'adventure' },
        { label: 'Apocalypse', value: 'apocalypse' },
        { label: 'Dark', value: 'dark' },
        { label: 'Demons', value: 'demons' },
        { label: 'Dungeon', value: 'dungeon' },
        { label: 'Fantasy', value: 'fantasy' },
        { label: 'Game', value: 'game' },
        { label: 'Genius', value: 'genius' },
        { label: 'Genius MC', value: 'genius mc' },
        { label: 'Harem', value: 'harem' },
        { label: 'Hero', value: 'hero' },
        { label: 'Hunter', value: 'hunter' },
        { label: 'Magic', value: 'magic' },
        { label: 'Monsters', value: 'monsters' },
        { label: 'Murim', value: 'murim' },
        { label: 'Necromancer', value: 'necromancer' },
        { label: 'Necromancy', value: 'necromancy' },
        { label: 'Overpowered', value: 'overpowered' },
        { label: 'Overpowered MC', value: 'overpowered mc' },
        { label: 'Rebirth', value: 'rebirth' },
        { label: 'Regression', value: 'regression' },
        { label: 'Reincarnation', value: 'reincarnation' },
        { label: 'Revenge', value: 'revenge' },
        { label: 'Swordmaster', value: 'swordmaster' },
        { label: 'Swordsman', value: 'swordsman' },
        { label: 'System', value: 'system' },
        { label: 'Tower', value: 'tower' },
        { label: 'Transmigration', value: 'transmigration' },
        { label: 'Villain', value: 'villain' },
      ],
      type: FilterTypes.Picker,
    },
    status: {
      label: 'Status',
      value: '',
      options: [
        { label: 'All', value: '' },
        { label: 'Ongoing', value: 'ongoing' },
        { label: 'Completed', value: 'completed' },
        { label: 'Paused', value: 'paused' },
        { label: 'Dropped', value: 'dropped' },
      ],
      type: FilterTypes.Picker,
    },
  } satisfies Filters;
}

export default new HelioScansPlugin();
