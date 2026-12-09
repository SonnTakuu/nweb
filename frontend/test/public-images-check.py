"""Guest photo regression in Chromium against a disposable NWEB with public galleries.

Run with: python frontend/test/public-images-check.py http://127.0.0.1:PORT [evidence-dir]
"""
import os
import re
import sys
from pathlib import Path
from time import monotonic
from urllib.parse import urlsplit

from playwright.sync_api import expect, sync_playwright

base = sys.argv[1].rstrip('/')
assert urlsplit(base).hostname == '127.0.0.1', 'Use a disposable loopback fixture'
out = Path(sys.argv[2]) if len(sys.argv) > 2 else None
raw = '{"error":{"code":"rate_limited","message":"原始 JSON 不可出现"}}'
attachment = re.compile(r'/api/public/att/[^?]+(?:\?thumbnail=true)?$')


def scenario(browser, mode):
    page = browser.new_page(viewport={'width': 1032, 'height': 1376}, device_scale_factor=2,
                            is_mobile=True, has_touch=True, service_workers='block')
    page.set_default_timeout(5000)
    errors, hits, replies = [], [], []
    target = None
    original = None
    page.on('pageerror', lambda e: errors.append(str(e)))

    def respond(route):
        nonlocal target, original
        url = route.request.url
        if target is None and url.endswith('?thumbnail=true'):
            target = url
        if url != target and not (target and url == target.split('?')[0]):
            return route.continue_()
        if url == target:
            hits.append(monotonic())
            if mode not in ('decode', 'unavailable') and len(hits) <= {'auto': 2, 'leave': 3, 'manual': 3}[mode]:
                replies.append(monotonic())
                return route.fulfill(status=429, headers={'Retry-After': '2' if mode == 'manual' and len(hits) == 3 else '1'},
                                     content_type='application/json; charset=utf-8', body=raw)
            if mode == 'decode':
                return route.fulfill(status=200, content_type='image/jpeg', body='unsupported image fixture')
            if mode == 'unavailable':
                return route.fulfill(status=415, headers={'X-NWeb-Thumbnail': 'unavailable'})
        elif mode == 'auto' or (mode == 'decode' and original is None):
            if mode == 'decode':
                original = b''
            return route.fulfill(status=429, content_type='application/json; charset=utf-8', body=raw)
        elif mode in ('decode', 'unavailable'):
            real = route.fetch()
            assert real.ok
            original = real.body()
            return route.fulfill(response=real)
        route.continue_()

    page.route(attachment, respond)
    page.goto(base + '/?lang=zh')
    page.locator('#splash').wait_for(state='hidden')
    assert page.evaluate('document.documentElement.classList.contains("guest") && API.live')
    url = page.url
    if mode in ('decode', 'unavailable'):
        card = page.locator('#view .phbad .pfile').first
        expect(card).to_be_visible()
        assert target is not None
        assert card.evaluate('''card => {
            const tile = card.parentElement.getBoundingClientRect();
            const icon = card.lastElementChild.getBoundingClientRect();
            return icon.width > 0 && icon.top >= tile.top && icon.bottom <= tile.bottom &&
                card.contains(document.elementFromPoint(icon.x + icon.width / 2, icon.y + icon.height / 2));
        }'''), 'The save icon must fit in the tile and be clickable'
        if out and mode == 'decode':
            page.screenshot(path=out/'download-card.png')
        if mode == 'decode':
            downloads = []
            page.on('download', lambda d: downloads.append(d))
            with page.expect_response(lambda r: r.url == target.split('?')[0] and r.status == 429):
                card.click()
            page.wait_for_timeout(150)
            assert page.url == url and not downloads
        with page.expect_download() as info:
            card.click()
        assert info.value.suggested_filename == card.locator('b').inner_text()
        assert Path(info.value.path()).read_bytes() == original and original
        assert page.url == url and len(hits) == 1
        print(f'{mode}: saved original bytes, no page navigation', flush=True)
    else:
        thumb = page.locator('#view [data-pub-state=waiting]').first
        expect(thumb).to_be_attached()
        target_img = page.locator(f'#view img[data-pub-thumb="{urlsplit(target).path}?thumbnail=true"]')
        tile = target_img.locator('..')
        expect(tile.locator('.imph')).to_be_visible()
        if mode == 'auto':
            tile.click()
            back = page.locator('#pv .ptop [data-shut]')
            expect(page.locator('#pvs [role=status]')).to_be_visible()
            assert '原始 JSON 不可出现' not in page.locator('body').inner_text()
            assert page.url.startswith(base + '/posts/')
            back.click()
            assert page.url == url
        if mode == 'leave':
            page.goto(base + '/robots.txt')
            page.wait_for_timeout(1250)
            assert len(hits) == 1, hits
        else:
            if mode == 'manual':
                retry = tile.get_by_role('button', name='重试')
                expect(retry).to_be_disabled()
                assert len(hits) == 3
                expect(retry).to_be_enabled()
                page.wait_for_timeout(250)
                assert len(hits) == 3 and page.url == url
                if out:
                    page.screenshot(path=out/'thumbnail-retry.png')
                retry.click()
                assert page.url == url and not page.locator('#pv').count()
            target_img.evaluate('im => new Promise((resolve, reject) => { if (im.naturalWidth) return resolve(); im.addEventListener("load", resolve, {once:true}); setTimeout(() => reject(Error("thumbnail did not recover")), 3500); })')
            assert len(hits) == (4 if mode == 'manual' else 3), hits
            for index, (hit, reply) in enumerate(zip(hits[1:], replies)):
                assert hit - reply >= (1.99 if index == 2 else .99), (hits, replies)
            assert not tile.locator('.imph').count()
        print(f'{mode}: request count={len(hits)}, gaps={[round(x-y, 2) for x,y in zip(hits[1:], replies)]}', flush=True)
    assert not errors, errors
    page.close()


with sync_playwright() as p:
    browser = p.chromium.launch(executable_path=os.environ.get('VC_CHROMIUM'))
    for name in ('auto', 'manual', 'leave', 'decode', 'unavailable'):
        scenario(browser, name)
    browser.close()
