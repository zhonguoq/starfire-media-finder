import type { MediaIntent, MediaType } from "../types.js";

const ANIME_HINTS =
  /(?:番剧|新番|动漫|动画|ova|oad|剧场版|anime|bangumi|bgm|日漫|国漫|轻改|漫改|葬送的芙莉莲|进击的巨人|鬼灭之刃|咒术回战|间谍过家家|海贼王|火影忍者|eva|新世纪福音战士)/i;

const DOCUMENTARY_HINTS = /(?:纪录片|记录片|documentary|bbc|nhk|国家地理|planet earth)/i;

const TV_HINTS =
  /(?:第\s*\d+\s*季|s\d{1,2}(?:e\d{1,3})?|美剧|日剧|韩剧|英剧|港剧|台剧|国产剧|连续剧|剧集|全集|全\d+集|series|season)/i;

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

  // Extract season & episode (S01E02, S2, 第2季, 第12集)
  let season: number | undefined;
  let episode: number | undefined;

  const seMatch = working.match(/\bs(\d{1,2})\s*e(\d{1,3})\b/i);
  if (seMatch?.[1] && seMatch?.[2]) {
    season = Number(seMatch[1]);
    episode = Number(seMatch[2]);
    working = working.replace(seMatch[0], " ");
  } else {
    const sMatch = working.match(/\bs(\d{1,2})\b/i) ?? working.match(/第\s*(\d{1,2})\s*季/);
    if (sMatch?.[1]) {
      season = Number(sMatch[1]);
      working = working.replace(sMatch[0], " ");
    }
    const eMatch = working.match(/\bep?(\d{1,3})\b/i) ?? working.match(/第\s*(\d{1,3})\s*[集话話]/);
    if (eMatch?.[1]) {
      episode = Number(eMatch[1]);
      working = working.replace(eMatch[0], " ");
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
  } else if (season !== undefined || episode !== undefined || TV_HINTS.test(trimmed)) {
    mediaType = "tv";
  } else if (MOVIE_HINTS.test(trimmed)) {
    mediaType = "movie";
  }

  // Clean conversational filler words while preserving actual title
  const cleanedTitle = working
    .replace(
      /(?:帮我找一下|帮我找|给我找|搜一下|搜索|找一下|想看|下载|资源|网盘|百度网盘|115网盘|115|磁力|种子|高清|蓝光|原盘|全集|电影|美剧|日剧|韩剧|英剧|剧集|番剧|新番|动漫|动画|纪录片|字幕版|内嵌字幕|外挂字幕)/gi,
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
    episode,
    preferredResolution,
    preferredSubtitle,
    includeNiche
  };
}
