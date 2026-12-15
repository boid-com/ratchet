#!/usr/bin/env node
/**
 * Take a screenshot of a local web page for a capture recipe (PRODUCT REV-10; lane F, E8):
 *
 *   node "$RATCHET_UI_SCREENSHOT" <page.html | site directory> <out.png> [--width 1280] [--height 800]
 *
 * The page is opened from the file system in headless Chromium; every request that is not a local file is
 * refused, so nothing reaches the network and nothing listens on it. Exits non-zero, with the reason, when
 * the page cannot be opened or the picture cannot be written.
 */
import { existsSync, statSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
import { chromium } from '@playwright/test'

function usage(message) {
  console.error(
    `screenshot: ${message}\nusage: screenshot.mjs <page.html | directory> <out.png> [--width N] [--height N]`,
  )
  process.exit(2)
}

const args = process.argv.slice(2)
const positional = []
const size = { width: 1280, height: 800 }
for (let i = 0; i < args.length; i++) {
  const arg = args[i]
  if (arg === '--width' || arg === '--height') {
    const value = Number(args[++i])
    if (!Number.isInteger(value) || value < 100 || value > 4000) usage(`${arg} takes a whole number of pixels`)
    size[arg.slice(2)] = value
  } else positional.push(arg)
}
if (positional.length !== 2) usage('give the page and the picture to write')
let page = resolve(positional[0])
const out = resolve(positional[1])
if (existsSync(page) && statSync(page).isDirectory()) page = join(page, 'index.html')
if (!existsSync(page)) usage(`no such page: ${page}`)

const browser = await chromium.launch()
try {
  const context = await browser.newContext({ viewport: size })
  await context.route('**/*', (route) =>
    route.request().url().startsWith('file:') ? route.continue() : route.abort('blockedbyclient'),
  )
  const tab = await context.newPage()
  await tab.goto(pathToFileURL(page).href, { waitUntil: 'load', timeout: 30_000 })
  await tab.screenshot({ path: out, fullPage: true })
  console.log(`screenshot: ${out}`)
} finally {
  await browser.close()
}
