import fetch from "node-fetch";
import express from "express";
import * as dotenv from "dotenv";
import { createCanvas, loadImage } from "canvas";
import cors from "cors";
import { config } from "./Constants.js";
import * as cheerio from "cheerio";
import sharp from "sharp";
import NodeCache from 'node-cache';
import fs from 'fs';
import path from 'path';
import { searchGames } from "./igdbService.js";
import { searchMedia } from './tmdbService.js';

dotenv.config();

const cache = new NodeCache({
  stdTTL: 3600, // 1hr
  checkperiod: 600, // Check for expired keys every 10 minutes
  useClones: false,
  maxKeys: 1000
});

// Image cache for star and hardmode images
const imageCache = {
  star: null,
  altStar: null,
  hm: null
};

async function getStarImage(altColor = false) {
  const key = altColor ? "altStar" : "star";
  if (!imageCache[key]) {
    imageCache[key] = await loadImage(altColor ? "./star_brown.png" : "./star.png");
  }
  return imageCache[key];
}

async function getHardModeImage() {
  if (!imageCache.hm) {
    imageCache.hm = await loadImage("./hm.png");
  }
  return imageCache.hm;
}

// Middleware functions
const asyncHandler = (fn) => (req, res, next) => {
  Promise.resolve(fn(req, res, next)).catch(next);
};

const cacheMiddleware = (cache, keyGenerator) => {
  return (req, res, next) => {
    // Search responses are dynamic; never let browsers or proxies cache them.
    res.set('Cache-Control', 'no-store');
    const cacheKey = keyGenerator(req);
    const cachedResult = cache.get(cacheKey);
    if (cachedResult) {
      return res.send(cachedResult);
    }
    // Store cache key for later use in route handler
    req.cacheKey = cacheKey;
    next();
  };
};

const validateQuery = (param, validator) => {
  return (req, res, next) => {
    const value = req.query[param];
    if (!validator(value)) {
      return res.status(400).json({ error: `Invalid ${param}` });
    }
    next();
  };
};

const cacheResponse = (cache, key, data, ttl = 3600) => {
  cache.set(key, data, ttl);
  return data;
};

const app = express();
const URL = config.url;
const port = config.port;

// API responses are dynamic and cached in-process by NodeCache. Disable HTTP
// ETag/304 revalidation so clients never reuse a stale cached body.
app.disable('etag');

let corsOptions = {
  origin: [URL],
};
app.use(cors(corsOptions));
app.use(express.json());

// Global error handler
app.use((err, req, res, next) => {
  console.error('Error:', err);
  res.status(500).json({ error: 'Internal server error' });
});

// Load board configurations from JSON file
let BOARD_CONFIGS = null;

function loadBoardConfigs() {
  if (!BOARD_CONFIGS) {
    try {
      const configPath = path.join(process.cwd(), 'board-configs.json');
      const configData = fs.readFileSync(configPath, 'utf8');
      BOARD_CONFIGS = JSON.parse(configData);
    } catch (error) {
      console.error('Failed to load board configurations:', error);
    }
  }
  return BOARD_CONFIGS;
}

const PROMPT_LIST = [
  "Trans or Nonbinary Protagonist",
  "Judge a Book By Its Title",
  "Translated",
  "Small Press or Self Published",
  "Unusual Transportation",
  "The Afterlife",
  "Game Changer",
  "Vacation Spot",
  "Five Short Stories",
  "Older Protagonist",
  "Duology Part 1",
  "r/Fantasy Book Club or Readalong Book",
  "Published in 2026",
  "Explorers and Rangers",
  "Duology Part 2",
  "One-Word Title",
  "Non-Human Protagonist",
  "Middle Grade",
  "First Contact",
  "Murder Mystery",
  "Cat Squasher",
  "Feast Your Eyes on This",
  "Published in the 70s",
  "Politics and Court Intrigue",
  "Author of Color",
];

// Helper functions
function getBoardConfig(boardName, bodyLength = 0) {
  const configs = loadBoardConfigs();
  const config = configs[boardName];
  if (!config) {
    throw new Error(`Unknown board type: ${boardName}`);
  }

  // Flatten the nested config structure for backward compatibility
  const flatConfig = {
    ...config.dimensions,
    ...config.grid,
    ...config.stars,
    ...config.hardMode,
    features: config.features || []
  };

  // Handle dynamic fileName for rfantasy
  if (boardName === 'rfantasy') {
    flatConfig.fileName = bodyLength > 25 ? config.altFileName : config.fileName;
    flatConfig.yCanvas = bodyLength > 25 ? config.dimensions.altYCanvas : config.dimensions.yCanvas;
  } else {
    flatConfig.fileName = config.fileName;
  }

  return flatConfig;
}

async function createCanvasWithBackground(fileName, xCanvas, yCanvas) {
  const canvas = createCanvas(xCanvas, yCanvas);
  const ctx = canvas.getContext("2d");
  ctx.textAlign = "center";

  try {
    const image = await loadImage(`./${fileName}.png`);
    ctx.drawImage(image, 0, 0);
  } catch (error) {
    console.error(`Failed to load background image: ${fileName}.png`, error);
    throw new Error('Failed to load board template');
  }

  return { canvas, ctx };
}

async function processBookCover(imgLink) {
  try {
    const coverBuffer = await getImageBuffer(imgLink);
    return await sharp(coverBuffer).toFormat("png").toBuffer();
  } catch (error) {
    console.error('Failed to process book cover:', error);
    throw new Error('Failed to process book cover image');
  }
}

async function drawBookCover(ctx, coverImg, config, i, j) {
  const image = await loadImage(coverImg);
  ctx.drawImage(
    image,
    config.xCover + config.xCoverPad * j,
    config.yCover + config.yCoverPad * i,
    config.wCover,
    config.hCover
  );
}

async function drawStars(ctx, config, prompt, i, j) {
  
  const fullStars = Math.floor(prompt.starRating);
  const hasHalfStar = prompt.starRating % 1 !== 0;

  if (config.fileName.includes('fullybooked26')) {
    const starImage = await getStarImage(true);
    const y = config.yStar + config.yCoverPad * i;
    // Horizontal star layout
    for (let k = 0; k < fullStars; k++) {
      ctx.drawImage(
        starImage,
        5 + config.xCover + k * config.xStarPad + config.xCoverPad * j,
        y,
        config.wStar,
        config.hStar
      );
    }
    if (hasHalfStar) {
      const x = 5 + config.xCover + fullStars * config.xStarPad + config.xCoverPad * j;

      ctx.save();
      ctx.beginPath();
      ctx.rect(x, y, config.wStar / 2, config.hStar);
      ctx.clip();
      ctx.drawImage(starImage, x, y, config.wStar, config.hStar);
      ctx.restore();
    }
  } else if (config.fileName.includes('fullybooked27')) {
    const starImage = await getStarImage(true);
    const x = config.xStar + config.xCoverPad * j;
    const yStart = config.yStar + config.yCoverPad * i;
    // Vertical star layout in the side strip
    for (let k = 0; k < fullStars; k++) {
      ctx.drawImage(
        starImage,
        x,
        yStart + k * config.yStarPad,
        config.wStar,
        config.hStar
      );
    }
    if (hasHalfStar) {
      const y = yStart + fullStars * config.yStarPad;

      ctx.save();
      ctx.beginPath();
      ctx.rect(x, y, config.wStar / 2, config.hStar);
      ctx.clip();
      ctx.drawImage(starImage, x, y, config.wStar, config.hStar);
      ctx.restore();
    }
  } else {
    const starImage = await getStarImage();
    const x = config.xStar + config.xCoverPad * j;
    const yStart = 10 + config.yCover + config.yCoverPad * i;
    // Vertical star layout
    for (let k = 0; k < fullStars; k++) {
      ctx.drawImage(
        starImage,
        x,
        yStart + k * config.yStarPad,
        config.wStar,
        config.hStar
      );
    }
    if (hasHalfStar) {
      const y = yStart + fullStars * config.yStarPad;

      ctx.save();
      ctx.beginPath();
      ctx.rect(x, y, config.wStar / 2, config.hStar);
      ctx.clip();
      ctx.drawImage(starImage, x, y, config.wStar, config.hStar);
      ctx.restore();
    }
  }

}

async function drawHardMode(ctx, config, prompt, i, j) {
  if (config.fileName.includes('rfantasy') && prompt.hardMode) {
    const hmImage = await getHardModeImage();
    ctx.drawImage(
      hmImage,
      config.xStar - 12 + config.xCoverPad * j,
      config.yHardMode + config.yCoverPad * i,
      config.wHardMode,
      config.hHardMode
    );
  }
}

async function drawPromptText(ctx, config, prompt, idx, i, j, promptStart) {
  if (!config.fileName.includes('rfantasy')) return;

  ctx.font = "bold 20px Calibri";
  const dummyImage = await loadImage("./star.png"); // Using star.png as dummy for text rendering
  printAtWordWrap(
    ctx,
    prompt.prompt || PROMPT_LIST[idx],
    25 + config.xCoverPad / 2 + config.xCoverPad * j,
    i == 0 ? promptStart : promptStart + 533 + 490 * (i - 1),
    20,
    320
  );
}

async function drawTitleAuthor(ctx, config, prompt, starRating, i, j) {
  if (!config.fileName.includes('fullybooked25') || !prompt.isFilled) return;

  ctx.font = "20px Calibri";
  ctx.fillStyle = "white";

  var titleText = prompt.title.split("(")[0].trim();
  var authorText = prompt.author.split(",")[0].trim();
  var ratingText = starRating != 0 ? ` - ${starRating}★` : "";
  const dummyImage = await loadImage("./star.png"); // Using star.png as dummy for text rendering
  printAtWordWrap(
    ctx,
    titleText + " by " + authorText + ratingText || "",
    35 + config.xCoverPad / 2 + config.xCoverPad * j,
    715 + 375 * i,
    20,
    215
  );
}


async function drawExtraStories(ctx, reqBody, config, promptStart) {
  if (!config.fileName.includes('rfantasy')) return;

  ctx.font = "bold 20px Calibri";
  const dummyImage = await loadImage("./star.png");
  printAtWordWrap(
    ctx,
    "Other short stories read:",
    25 + config.xCoverPad / 2,
    promptStart + 553 + 490 * 4,
    20,
    320
  );

  ctx.font = "20px Calibri";
  for (let i = 25; i < 29; i++) {
    const prompt = reqBody[i];
    if (!prompt?.isFilled) continue;

    const dummyImage2 = await loadImage("./star.png");
    printAtWordWrap(
      ctx,
      prompt.title.split("(")[0] + " by " + prompt.author,
      25 + config.xCoverPad / 2 + config.xCoverPad * ((i % 25) + 1),
      promptStart + 553 + 490 * 4,
      20,
      320
    );
  }
}

async function drawBoard(ctx, reqBody, config) {
  const promptStart = 325;

  for (let i = 0; i < 5; i++) {
    const titlePad = i == 1 ? 530 : 486;
    const titleStart = i == 1 ? 370 : 414;

    for (let j = 0; j < 5; j++) {
      const idx = 5 * i + j;
      const prompt = reqBody[idx];

      ctx.font = "20px Calibri";

      if (prompt?.isFilled) {
        const titleText = prompt.title.split("(")[0];

        const coverImg = await processBookCover(prompt.imgLink);
        await drawBookCover(ctx, coverImg, config, i, j);
        await drawStars(ctx, config, prompt, i, j);
        await drawHardMode(ctx, config, prompt, i, j);
        if (config.fileName.includes('rfantasy')) {
          printAtWordWrap(
            ctx,
            titleText,
            25 + config.xCoverPad / 2 + config.xCoverPad * j,
            titleStart + titlePad * i,
            20,
            320
          );
        }
      }

      await drawPromptText(ctx, config, prompt, idx, i, j, promptStart);
      await drawTitleAuthor(ctx, config, prompt, prompt.starRating, i, j);
    }
  }

  await drawExtraStories(ctx, reqBody, config, promptStart);
}

async function generateBingoBoard(boardName, reqBody) {
  const config = getBoardConfig(boardName, reqBody.length);
  const { canvas, ctx } = await createCanvasWithBackground(config.fileName, config.xCanvas, config.yCanvas);

  await drawBoard(ctx, reqBody, config);

  const img = canvas.toDataURL();
  const data = img.replace(/^data:image\/\w+;base64,/, "");
  return Buffer.from(data, "base64");
}
const GOODREADS_HEADERS = {
  Accept: "application/json",
  "User-Agent": "book-bingo/1.1"
};
const SEARCH_MAX_ATTEMPTS = 2;
const SEARCH_RETRY_DELAY_MS = 500;
const SEARCH_TIMEOUT_MS = 8000;

async function fetchSearchResults(inputValue) {
  const response = await fetch(
    `https://www.goodreads.com/book/auto_complete?format=json&q=${encodeURIComponent(inputValue)}`,
    {
      headers: GOODREADS_HEADERS,
      signal: AbortSignal.timeout(SEARCH_TIMEOUT_MS)
    }
  );

  if (!response.ok) {
    throw new Error(`Goodreads search returned HTTP ${response.status}`);
  }

  const body = await response.text();
  let books;
  try {
    books = JSON.parse(body);
  } catch (error) {
    const contentType = response.headers.get("content-type") || "unknown";
    throw new Error(`Goodreads search returned non-JSON response (${contentType})`);
  }

  if (!Array.isArray(books)) {
    throw new Error("Goodreads search returned an unexpected payload");
  }

  const resList = {};
  books.forEach((book, i) => {
    resList[i] = {
      id: i,
      title: book.title || "",
      author: book.author?.name || "",
      imgLink: (book.imageUrl || "").replace(/_[^]+_./g, ""),
      edition: book.workId
    };
  });

  return resList;
}

async function fetchSearchResultsWithRetry(inputValue) {
  let lastError;

  for (let attempt = 1; attempt <= SEARCH_MAX_ATTEMPTS; attempt++) {
    try {
      return await fetchSearchResults(inputValue);
    } catch (error) {
      lastError = error;
      console.error(`Goodreads search attempt ${attempt} failed for "${inputValue}": ${error.message}`);
      if (attempt < SEARCH_MAX_ATTEMPTS) {
        await new Promise((resolve) => setTimeout(resolve, SEARCH_RETRY_DELAY_MS));
      }
    }
  }

  throw lastError;
}

app.get("/scrape",
  validateQuery('search_q', (val) => val && val.length > 0),
  cacheMiddleware(cache, (req) => `search_${req.query.search_q.toLowerCase().trim()}`),
  asyncHandler(async (req, res) => {
    const resList = await fetchSearchResultsWithRetry(req.query.search_q);
    if (Object.keys(resList).length > 0) {
      cacheResponse(cache, req.cacheKey, resList);
    }
    res.send(resList);
  })
);

async function fetchAltCovers(editionId) {
  const resList = [];
  let imgSrc = null;

  const response = await fetch(
    `https://www.goodreads.com/work/editions/${editionId}?sort=num_ratings&filter_by_format=Paperback&per_page=10`
  );
  const body = await response.text();

  const $ = cheerio.load(body);

  $("div.elementList").each((i, element) => {
    let englishEditionFound = false;

    $(element).find('div.editionData div.moreDetails div.dataRow').each((j, row) => {
      const dataTitle = $(row).find('.dataTitle').text().trim();
      const dataValue = $(row).find('.dataValue').text().trim();

    // Check if the DataTitle is 'Edition language:' and DataValue is 'English'
    if (dataTitle === 'Edition language:' && dataValue === 'English') {
      englishEditionFound = true;
      return false; // Stop searching as we've found the correct language
    }
    });

    if (englishEditionFound) {
      imgSrc = $(element).find('img').attr('src').replace(/_[^]+_./g, "");;
      resList.push(imgSrc);
    }

    if (resList.length >= 4) {
      return false; // Break out of the loop
    }

  });

  return resList;
}

app.get("/altcovers",
  validateQuery('edition_id', (val) => val && val.length > 0),
  asyncHandler(async (req, res) => {
    const resList = await fetchAltCovers(req.query.edition_id);
    res.send(resList);
  })
);

async function fetchBooksJSON(inputValue) {
  const api_key = process.env.API_KEY;
  const fields =
    "items/volumeInfo(title,authors,industryIdentifiers,imageLinks)";
  const max = "5";

  const response = await fetch(
    `https://www.googleapis.com/books/v1/volumes?q=${inputValue}&maxResults=${max}&fields=${fields}`
  );
  const books = await response.json();
  return books.items;
}

app.get("/api",
  validateQuery('search_q', (val) => val && val.length > 0),
  cacheMiddleware(cache, (req) => `google_books_${req.query.search_q.toLowerCase().trim()}`),
  asyncHandler(async (req, res) => {
    const books = await fetchBooksJSON(req.query.search_q);
    res.send(cacheResponse(cache, req.cacheKey, books));
  })
);

app.get("/games/search",
  validateQuery('q', (val) => val && val.length > 0),
  asyncHandler(async (req, res) => {
    const resList = await searchGames(req.query.q, cache);
    res.send(resList);
  })
);

app.get("/media/search",
  validateQuery('q', (val) => val && val.length > 0),
  asyncHandler(async (req, res) => {
    const resList = await searchMedia(req.query.q, cache);
    res.send(resList);
  })
);

app.post("/canvas",
  validateQuery('board', (val) => val && ['fullybooked26', 'fullybooked27', 'rfantasy', 'bongo24'].includes(val)),
  asyncHandler(async (req, res) => {
    const boardBuffer = await generateBingoBoard(req.query.board, req.body);
    res.contentType("image/png");
    res.send(boardBuffer);
  })
);

function printAtWordWrap(context, text, x, y, lineHeight, fitWidth) {
  fitWidth = fitWidth || 0;

  if (fitWidth <= 0) {
    context.fillText(text, x, y);
    return;
  }
  var words = text.split(" ");
  var currentLine = 0;
  var idx = 1;
  while (words.length > 0 && idx <= words.length) {
    var str = words.slice(0, idx).join(" ");
    var w = context.measureText(str).width;
    if (w > fitWidth) {
      if (idx == 1) {
        idx = 2;
      }
      context.fillText(
        words.slice(0, idx - 1).join(" "),
        x,
        y + lineHeight * currentLine
      );
      currentLine++;
      words = words.splice(idx - 1);
      idx = 1;
    } else {
      idx++;
    }
  }
  if (idx > 0)
    context.fillText(words.join(" "), x, y + lineHeight * currentLine);
}

async function getImageBuffer(imageUrl) {
  const response = await fetch(imageUrl);
  const imgResponse = response.arrayBuffer();
  return imgResponse;
}

app.get("/cache/stats", (req, res) => {
  res.json(cache.getStats());
});

app.post("/cache/clear", (req, res) => {
  // TODO: authorization
  cache.flushAll();
  res.json({ message: "Cache cleared successfully" });
});

app.get("/stats.js", async (req, res) => {
    const scriptText = await fetch("https://cloud.umami.is/script.js");
    res.send(await scriptText.text())
});

app.listen(port, "0.0.0.0", () => {
  console.log("app listening on port " + port);
});
