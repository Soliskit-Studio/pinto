import assert from 'node:assert/strict'
import { describe, test, before, after } from 'node:test'
import type { Browser, BrowserContext, Page } from 'playwright'
import { launchBrowser, startServer, type Server } from './helpers.ts'

// Witness for pinto issue 45: on phones the presenter bar floated over the
// attendee videos, so the bottom of the last video stayed hidden behind the
// bar even with the page scrolled all the way down. The bar now holds its
// own space below the scrolling attendee list: the last video scrolls fully
// clear of it, and in a short call the bar still sits at the bottom.

let server: Server
let browser: Browser

before(async () => {
  ;[server, browser] = await Promise.all([startServer(), launchBrowser()])
})
after(async () => {
  await browser.close()
  await server.stop()
})

async function joinRoom(context: BrowserContext, room: string): Promise<Page> {
  const page = await context.newPage()
  await page.goto(`/room/${room}`)
  await page.getByRole('button', { name: 'Turn On Camera' }).click()
  await page.getByRole('button', { name: 'Join', exact: true }).click()
  return page
}

/** Opens a room with `people` members at a phone viewport; the last page to
 * join is the observer, with every remote video flowing at 640x480 */
async function callOnPhone(room: string, people: number) {
  const contexts: BrowserContext[] = []
  const pages: Page[] = []
  for (let i = 0; i < people; i++) {
    const context = await browser.newContext({
      baseURL: server.url,
      viewport: { width: 375, height: 667 }
    })
    context.setDefaultTimeout(10_000)
    contexts.push(context)
    pages.push(await joinRoom(context, room))
  }
  const observer = pages[pages.length - 1]
  await observer.waitForFunction((expected) => {
    const videos = [...document.querySelectorAll('.attendee-grid video')]
    return (
      videos.length === expected &&
      videos.every(
        (video) =>
          (video as HTMLVideoElement).videoWidth === 640 &&
          (video as HTMLVideoElement).readyState >= 2
      )
    )
  }, people - 1)
  return { contexts, observer }
}

interface Clearance {
  lastVideoBottom: number
  barTop: number
  barBottom: number
  viewportHeight: number
}

async function measure(page: Page): Promise<Clearance | null> {
  return page.evaluate(() => {
    const videos = [...document.querySelectorAll('.attendee-grid video')]
    const last = videos.at(-1)?.getBoundingClientRect()
    const bar = document.querySelector('.presenter')?.getBoundingClientRect()
    if (!last || !bar) return null
    return {
      lastVideoBottom: last.bottom,
      barTop: bar.top,
      barBottom: bar.bottom,
      viewportHeight: window.innerHeight
    }
  })
}

void describe('Attendee video clearance (pinto issue 45)', () => {
  void test('the last video scrolls fully clear of the presenter bar', async () => {
    const { contexts, observer } = await callOnPhone('clearance-long', 3)
    try {
      // Scroll the attendee list all the way down
      await observer.evaluate(() => {
        const list = document.querySelector('.attendees')
        if (list) list.scrollTop = list.scrollHeight
        window.scrollTo(0, document.documentElement.scrollHeight)
      })
      const measured = await measure(observer)
      assert.ok(measured, 'expected a remote attendee tile and the bar')
      assert.ok(
        measured.lastVideoBottom <= measured.barTop + 0.5,
        `last video bottom ${String(measured.lastVideoBottom)} is under the bar top ${String(measured.barTop)}`
      )
      assert.ok(
        Math.abs(measured.barBottom - measured.viewportHeight) <= 1,
        `bar bottom ${String(measured.barBottom)} is not at the viewport bottom ${String(measured.viewportHeight)}`
      )
    } finally {
      await Promise.all(contexts.map((context) => context.close()))
    }
  })

  void test('a short call keeps its video clear and the bar at the bottom', async () => {
    const { contexts, observer } = await callOnPhone('clearance-short', 2)
    try {
      const measured = await measure(observer)
      assert.ok(measured, 'expected a remote attendee tile and the bar')
      assert.ok(
        measured.lastVideoBottom <= measured.barTop + 0.5,
        `last video bottom ${String(measured.lastVideoBottom)} is under the bar top ${String(measured.barTop)}`
      )
      assert.ok(
        Math.abs(measured.barBottom - measured.viewportHeight) <= 1,
        `bar bottom ${String(measured.barBottom)} is not at the viewport bottom ${String(measured.viewportHeight)}`
      )
    } finally {
      await Promise.all(contexts.map((context) => context.close()))
    }
  })
})
