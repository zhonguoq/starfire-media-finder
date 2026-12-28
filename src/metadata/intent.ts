import type { MediaIntent, MediaType } from "../types.js";
import { parseChineseNumber } from "../search/series.js";

const ANIME_HINTS =
  /(?:番剧|新番|动漫|动画|ova|oad|剧场版|anime|bangumi|bgm|日漫|国漫|轻改|漫改|葬送的芙莉莲|进击的巨人|鬼灭之刃|咒术回战|间谍过家家|海贼王|火影忍者|eva|新世纪福音战士)/i;

const DOCUMENTARY_HINTS = /(?:纪录片|记录片|documentary|bbc|nhk|国家地理|planet earth)/i;

const TV_HINTS =
  /(?:第\s*[一二三四五六七八九十两\d]+\s*(?:季|[期]?\s*[-~至到]\s*第?\s*[一二三四五六七八九十两\d]+\s*[季期])|\b\d{1,2}\s*[-~至到]\s*\d{1,2}\s*季|s\d{1,2}(?:e\d{1,3})?|美剧|日剧|韩剧|英剧|港剧|台剧|国产剧|连续剧|剧集|全集|全\d+集|更新至\s*第?\d+[集话話]|series|season)/i;

const MOVIE_HINTS = /(?:电影|影片|大片|院线|movie|film|蓝光|remux)/i;

const NICHE_HINTS =
  /(?:番号|无码|有码|\bav\b|\b(?!(?:bd|hd|sd|web|hevc|avc|hdr|dts|aac|uhd|remux|bdrip|webrip|x264|x265|h264|h265|hal)-)[a-z]{2,6}-\d{3,5}\b(?![pi]\b))/i;

export function parseMediaIntent(rawQuery: string): MediaIntent {
  const trimmed = rawQuery.trim();
  let working = trimmed;

  // Extract 4-digit year (1920..2035)
  let year: number | undefined;
  const yearMatch = working.match(/\b(19[2-9]\d|20[0-3]\d)\b/);
  if (yearMatch?.[1]) {
    year = Number(yearMatch[1]);
    working = working.replace(yearMatch[0], " ");
  }

  // Extract season & episode (combined SxxEyy incremental/range phrases BEFORE plain SxxEyy!)
  let season: number | undefined;
  let seasonFrom: number | undefined;
  let seasonTo: number | undefined;
  let episode: number | undefined;
  let episodeFrom: number | undefined;
  let episodeTo: number | undefined;

  const seRangeMatch = working.match(
    /\bs(\d{1,2})\s*e[pp]?(\d{1,3})\s*[-~至到]\s*(?:s\d{1,2}\s*)?(?:e[pp]?)?(\d{1,3})\b/i
  );
  const seAfterMatch = !seRangeMatch
    ? working.match(/\bs(\d{1,2})\s*e[pp]?(\d{1,3})\s*(?:之后|以后|后面|往后)/i)
    : null;
  const seFromMatch = !seRangeMatch && !seAfterMatch
    ? working.match(/\bs(\d{1,2})\s*e[pp]?(\d{1,3})\s*(?:开始|起|\+)/i)
    : null;
  const seMatch = !seRangeMatch && !seAfterMatch && !seFromMatch
    ? working.match(/\bs(\d{1,2})\s*e(\d{1,3})\b/i)
    : null;

  if (seRangeMatch?.[1] && seRangeMatch?.[2] && seRangeMatch?.[3]) {
    const s = Number(seRangeMatch[1]);
    const a = Number(seRangeMatch[2]);
    const b = Number(seRangeMatch[3]);
    if (s >= 1 && s <= 30 && a >= 1 && b >= a && b <= 500) {
      season = s;
      episodeFrom = a;
      episodeTo = b;
      working = working.replace(seRangeMatch[0], " ");
    }
  } else if (seAfterMatch?.[1] && seAfterMatch?.[2]) {
    const s = Number(seAfterMatch[1]);
    const n = Number(seAfterMatch[2]);
    if (s >= 1 && s <= 30 && n >= 1 && n < 500) {
      season = s;
      episodeFrom = n + 1;
      working = working.replace(seAfterMatch[0], " ");
    }
  } else if (seFromMatch?.[1] && seFromMatch?.[2]) {
    const s = Number(seFromMatch[1]);
    const n = Number(seFromMatch[2]);
    if (s >= 1 && s <= 30 && n >= 1 && n <= 500) {
      season = s;
      episodeFrom = n;
      working = working.replace(seFromMatch[0], " ");
    }
  } else if (seMatch?.[1] && seMatch?.[2]) {
    season = Number(seMatch[1]);
    episode = Number(seMatch[2]);
    working = working.replace(seMatch[0], " ");
  } else {
    // Check multi-season ranges BEFORE single season so "第一季到第四季" never collapses to season=1!
    const multiSeasonRange =
      working.match(/\bs0?(\d{1,2})\s*[-~至到]\s*s?0?(\d{1,2})\b/i) ??
      working.match(
        /第\s*([一二三四五六七八九十两\d]{1,3})\s*[季期]?\s*[-~至到]\s*第?\s*([一二三四五六七八九十两\d]{1,3})\s*[季期]/
      );
    const allSeasonsMatch = !multiSeasonRange
      ? working.match(/全\s*([一二三四五六七八九十两\d]{1,3})\s*季/)
      : null;

    if (multiSeasonRange?.[1] && multiSeasonRange?.[2]) {
      const s1 = parseChineseNumber(multiSeasonRange[1]);
      const s2 = parseChineseNumber(multiSeasonRange[2]);
      if (s1 && s2 && s1 >= 1 && s2 >= s1 && s2 <= 30) {
        if (s2 > s1) {
          seasonFrom = s1;
          seasonTo = s2;
        } else {
          season = s1;
        }
        working = working.replace(multiSeasonRange[0], " ");
      }
    } else if (allSeasonsMatch?.[1]) {
      const totalS = parseChineseNumber(allSeasonsMatch[1]);
      if (totalS && totalS >= 1 && totalS <= 30) {
        if (totalS > 1) {
          seasonFrom = 1;
          seasonTo = totalS;
        } else {
          season = 1;
        }
        working = working.replace(allSeasonsMatch[0], " ");
      }
    } else {
      const sMatch =
        working.match(/\bs(\d{1,2})\b/i) ??
        working.match(/第\s*([一二三四五六七八九十两\d]{1,3})\s*季/) ??
        working.match(/第\s*([一二三四五六1-6])\s*期/) ??
        working.match(/\b(\d{1,2})(?:st|nd|rd|th)\s*season\b/i);
      if (sMatch?.[1]) {
        const parsedS = parseChineseNumber(sMatch[1]);
        if (parsedS && parsedS >= 1 && parsedS <= 30) {
          season = parsedS;
          working = working.replace(sMatch[0], " ");
        }
      }
    }

    // 1) Explicit range: "第3-8集", "第2集-第5集", "3-8集", "第3至8集", "E03-E08", "EP03-08"
    const rangeMatch =
      working.match(
        /第?\s*([一二三四五六七八九十两\d]{1,3})\s*[集话話]?\s*[-~至到]\s*第?\s*([一二三四五六七八九十两\d]{1,3})\s*[集话話]/
      ) ?? working.match(/\be[pp]?(\d{1,3})\s*[-~至到]\s*(?:e[pp]?)?(\d{1,3})\b/i);
    if (rangeMatch?.[1] && rangeMatch?.[2]) {
      const a = parseChineseNumber(rangeMatch[1]);
      const b = parseChineseNumber(rangeMatch[2]);
      if (a && b && a >= 1 && b >= a && b <= 500) {
        episodeFrom = a;
        episodeTo = b;
        working = working.replace(rangeMatch[0], " ");
      }
    }

    // 2) Strict after: "第2集之后", "第2集以后", "第2集后面", "2集之后", "第二集之后", "E02之后"
    if (episodeFrom === undefined) {
      const afterMatch =
        working.match(/第?\s*([一二三四五六七八九十两\d]{1,3})\s*[集话話]\s*(?:之后|以后|后面|往后)/) ??
        working.match(/\be[pp]?(\d{1,3})\s*(?:之后|以后|后面|往后)/i);
      if (afterMatch?.[1]) {
        const n = parseChineseNumber(afterMatch[1]);
        if (n && n >= 1 && n < 500) {
          episodeFrom = n + 1;
          working = working.replace(afterMatch[0], " ");
        }
      }
    }

    // 3) Inclusive from: "从第3集开始", "从第3集起", "第3集起", "从第三集开始", "E03起", "E03+"
    if (episodeFrom === undefined) {
      const fromMatch =
        working.match(/从?\s*第?\s*([一二三四五六七八九十两\d]{1,3})\s*[集话話]\s*(?:开始|起)/) ??
        working.match(/从?\s*\be[pp]?(\d{1,3})\s*(?:开始|起|\+)/i);
      if (fromMatch?.[1]) {
        const n = parseChineseNumber(fromMatch[1]);
        if (n && n >= 1 && n <= 500) {
          episodeFrom = n;
          working = working.replace(fromMatch[0], " ");
        }
      }
    }

    // 4) Single episode only when no incremental range matched
    if (episodeFrom === undefined) {
      const eMatch =
        working.match(/\bep?(\d{1,3})\b/i) ??
        working.match(/第\s*([一二三四五六七八九十两\d]{1,3})\s*[集话話]/);
      if (eMatch?.[1]) {
        const n = parseChineseNumber(eMatch[1]);
        if (n && n >= 1 && n <= 500) {
          episode = n;
          working = working.replace(eMatch[0], " ");
        }
      }
    }
  }

  // Extract preferred resolution
  let preferredResolution: MediaIntent["preferredResolution"];
  if (/\bremux\b/i.test(working)) {
    preferredResolution = "REMUX";
    working = working.replace(/\bremux\b/gi, " ");
  } else if (/\b(?:(?:bd|hd|web|hevc)-)?(?:4k|2160p|uhd)\b/i.test(working)) {
    preferredResolution = "4K";
    working = working.replace(/\b(?:(?:bd|hd|web|hevc)-)?(?:4k|2160p|uhd)\b/gi, " ");
  } else if (/\bhdr(?:10\+?)?\b|杜比视界|dolby\s*vision/i.test(working)) {
    preferredResolution = "HDR";
    working = working.replace(/\bhdr(?:10\+?)?\b|杜比视界|dolby\s*vision/gi, " ");
  } else if (/\b(?:(?:bd|hd|web|hevc)-)?1080p?\b/i.test(working)) {
    preferredResolution = "1080p";
    working = working.replace(/\b(?:(?:bd|hd|web|hevc)-)?1080p?\b/gi, " ");
  } else if (/\b(?:(?:bd|hd|web|hevc)-)?720p?\b/i.test(working)) {
    preferredResolution = "720p";
    working = working.replace(/\b(?:(?:bd|hd|web|hevc)-)?720p?\b/gi, " ");
  }

  // Extract subtitle preference
  let preferredSubtitle: MediaIntent["preferredSubtitle"];
  if (/双语|中英|简英|繁英|bilingual/i.test(working)) {
    preferredSubtitle = "bilingual";
    working = working.replace(/(?:中英双语|双语|中英|简英|繁英)(?:字幕)?|\bbilingual\b/gi, " ");
  } else if (/繁中|繁体|正体/i.test(working)) {
    preferredSubtitle = "zh-TW";
    working = working.replace(/(?:繁中|繁体|正体)(?:字幕)?/gi, " ");
  } else if (/中字|简中|国语|汉语|中文/i.test(working)) {
    preferredSubtitle = "zh-CN";
    working = working.replace(/(?:中文字幕|中字|简中(?:字幕)?|国语配音?|国语)/gi, " ");
  } else if (/生肉|无字幕|raw\b/i.test(working)) {
    preferredSubtitle = "raw";
    working = working.replace(/生肉|无字幕|\braw\b/gi, " ");
  }

  // Detect media type (test NICHE_HINTS against working after resolution tags are stripped)
  let mediaType: MediaType = "unknown";
  let includeNiche = false;
  if (NICHE_HINTS.test(working)) {
    mediaType = "niche";
    includeNiche = true;
  } else if (ANIME_HINTS.test(trimmed)) {
    mediaType = "anime";
  } else if (DOCUMENTARY_HINTS.test(trimmed)) {
    mediaType = "documentary";
  } else if (
    season !== undefined ||
    seasonFrom !== undefined ||
    seasonTo !== undefined ||
    episode !== undefined ||
    episodeFrom !== undefined ||
    episodeTo !== undefined ||
    TV_HINTS.test(trimmed)
  ) {
    mediaType = "tv";
  } else if (MOVIE_HINTS.test(trimmed)) {
    mediaType = "movie";
  }

  // Clean conversational filler words while preserving actual title
  const cleanedTitle = working
    .replace(/(?:更新至|更至)\s*第?\s*\d{1,3}\s*[集话話]/g, " ")
    .replace(
      /(?:帮我找一下|帮我找|给我找|搜一下|搜索|找一下|我想看|我要看|想看|下载|资源|网盘|百度网盘|115网盘|115|磁力|种子|高清|蓝光|原盘|全集|全部剧集|全部季|所有剧集|电影|美剧|日剧|韩剧|英剧|剧集|番剧|新番|动漫|动画|纪录片|字幕版|内嵌字幕|外挂字幕|所有的内容|所有内容|全部内容|更新的集数|最新集数|新集数|后面的|之后的|以后|之后)/gi,
      " "
    )
    .replace(/[《》「」【】[\]()（）,，。！？!?:：/]+/g, " ")
    .replace(/\s+/g, " ")
    .trim();

  return {
    rawQuery: trimmed,
    cleanedTitle: cleanedTitle || trimmed,
    mediaType,
    year,
    season,
    seasonFrom,
    seasonTo,
    episode,
    episodeFrom,
    episodeTo,
    preferredResolution,
    preferredSubtitle,
    includeNiche
  };
}
