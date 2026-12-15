"""Optional Chromium end-to-end checks; no changes or calls to real providers."""
import argparse
import contextlib
import json
import os
from pathlib import Path
import statistics
import subprocess
import tempfile

from playwright.sync_api import sync_playwright


ROOT = Path(__file__).resolve().parents[1]
MESSAGE = 'Agrandis le bouton « Équipe » & <b>conserve le texte</b>.'


@contextlib.contextmanager
def editor(root, port=0):
    with tempfile.TemporaryDirectory() as settings:
        env = dict(os.environ, PORT=str(port), FRONTEDITOR_SETTINGS_DIR=settings)
        server = subprocess.Popen(['node', 'server.mjs'], cwd=root, env=env,
                                  stdout=subprocess.PIPE, text=True)
        try:
            url = server.stdout.readline().strip().split(' ')[-1]
            assert url.startswith('http://127.0.0.1:'), 'Cannot start local server'
            yield url + '/'
        finally:
            server.terminate()
            server.wait(timeout=10)


def link(url, message=MESSAGE):
    # Use the packaged guest, not a second implementation of the protocol.
    packaged = subprocess.check_output(['node', '-e', '''
const binary = require('node:fs').readFileSync('integrations/akasha/fronteditor/plugin.wasm');
const guest = new WebAssembly.Instance(new WebAssembly.Module(binary)).exports;
const request = Buffer.from(JSON.stringify({tool:'plugin.call', plugin_id:'fronteditor', action:null, args:[process.argv[1]]}));
const offset = guest.buffer_ptr();
new Uint8Array(guest.memory.buffer, offset, request.length).set(request);
const len = guest.run(request.length);
console.log(JSON.parse(Buffer.from(guest.memory.buffer, offset, len).toString()).url);
''', message], cwd=ROOT, text=True).strip()
    # Check the shipped destination, but never send a test to an existing editor.
    assert packaged.startswith('http://127.0.0.1:4173/#fronteditor=v1.')
    return url + '#' + packaged.split('#', 1)[1]


def measure(browser, url):
    page = browser.new_page()
    page.goto(url)
    page.locator('.tree-row[aria-current="true"]').first.wait_for()
    result = page.evaluate('''() => {
      // Isolate synchronous selection work from server, iframe and network.
      const resolve = window.fetch;
      window.fetch = (url, ...rest) => url === '/api/resolve'
        ? Promise.resolve(new Response('{"source":null}')) : resolve(url, ...rest);
      const tree = document.querySelector('#tree');
      const watch = new MutationObserver(() => {});
      watch.observe(tree, { childList: true });
      const size = tree.childElementCount;
      const runs = [];
      for (let i = 0; i < 6; i++) {
        const start = performance.now();
        for (let j = 0; j < 50; j++) tree.children[j % size].click();
        const ms = performance.now() - start;
        const added = watch.takeRecords().reduce((n, m) => n + m.addedNodes.length, 0);
        if (i) runs.push({ ms, added });
      }
      return { size, runs };
    }''')
    page.close()
    result['median_ms'] = statistics.median(r['ms'] for r in result['runs'])
    return result


def verify(browser, url, screenshots):
    page = browser.new_page(viewport={'width': 1400, 'height': 850})
    page.set_default_timeout(6500)
    errors, writes = [], []
    page.on('pageerror', lambda error: errors.append(str(error)))
    # An external link must not restore a saved launch, even if malformed.
    page.add_init_script('''if (location.hash.startsWith('#fronteditor')) {
      localStorage.setItem('fronteditor:recent-projects', JSON.stringify([{
        kind:'web', name:'Saved', directory:'.', url:'http://127.0.0.1:1/',
        launchId:'00000000-0000-0000-0000-000000000000'
      }]));
    }''')

    def guard(route):
        path = route.request.url.split('/api/')[-1]
        if route.request.method != 'GET' and path != 'resolve':
            writes.append(path)
            return route.fulfill(status=403, json={'error': 'Interdit en test'})
        route.continue_()

    page.route('**/api/**', guard)
    incoming = link(url)
    assert incoming.startswith(url + '#fronteditor=v1.')
    page.goto(incoming)
    page.locator('.tree-row[aria-current="true"]').first.wait_for()
    assert page.url == url
    request = page.locator('#request')
    assert request.input_value() == ''
    assert page.locator('#incoming-text').text_content() == MESSAGE
    assert page.locator('#incoming-text b').count() == 0
    assert not writes
    search = page.locator('#tree-search')
    search.fill('equipe')
    page.locator('.tree-row:visible').first.wait_for()
    search.fill('#nav-team')
    assert page.locator('.tree-row:visible').count() == 1
    search.press('Enter')
    page.locator('.tree-row[data-selector="#nav-team"][aria-current="true"]').wait_for()
    search.fill('unknown element')
    assert page.locator('.tree-row:visible').count() == 0
    search.press('Escape')
    assert page.locator('.tree-row:visible').count() > 1
    request.fill('Préserver mon texte.')
    page.locator('#insert-draft').click()
    expected = 'Préserver mon texte.\n' + MESSAGE
    assert request.input_value() == expected
    assert page.locator('#incoming').is_hidden()
    assert not writes
    page.evaluate("localStorage.removeItem('fronteditor:recent-projects')")
    page.reload()
    page.locator('.tree-row[aria-current="true"]').first.wait_for()
    assert request.input_value() == expected
    page.goto(url + '#fronteditor=v1.invalid!')
    page.locator('#toast').wait_for()
    assert page.locator('#incoming').is_hidden()
    assert request.input_value() == expected
    page.goto(incoming)
    page.locator('#incoming').wait_for()
    request.fill('x' * 4000)
    page.locator('#insert-draft').click()
    assert request.input_value() == 'x' * 4000 and page.locator('#incoming').is_visible()
    page.locator('#dismiss-draft').click()
    assert page.locator('#incoming').is_hidden()
    request.fill('Garder')
    page.locator('#suggestions button').first.click()
    assert request.input_value().startswith('Garder\n')
    assert not writes, writes
    assert not errors, errors
    page.close()

    bad = browser.new_page()
    bad.route('**/api/**', guard)
    bad.add_init_script('''localStorage.setItem('fronteditor:recent-projects', JSON.stringify([{
      kind:'web', name:'Saved', directory:'.', url:'http://127.0.0.1:1/',
      launchId:'00000000-0000-0000-0000-000000000000'
    }]))''')
    bad.goto(url + '#fronteditor=v1.invalid!')
    bad.locator('#toast').wait_for()
    bad.locator('.tree-row[aria-current="true"]').first.wait_for()
    assert bad.url == url and not writes
    bad.close()

    prompt = 'Augmente le contraste du bouton « Nouveau projet » sans changer sa taille.'
    mobile = browser.new_page(viewport={'width': 1400, 'height': 850})
    mobile.route('**/api/**', guard)
    mobile.goto(link(url, prompt))
    mobile.locator('.selection-card button').first.wait_for(timeout=6500)
    mobile.locator('.selection-source:not([disabled])').first.wait_for()
    if screenshots:
        mobile.screenshot(path=screenshots / 'fronteditor.png')
    mobile.set_viewport_size({'width': 390, 'height': 844})
    assert mobile.evaluate('document.documentElement.scrollWidth <= innerWidth')
    if screenshots:
        mobile.screenshot(full_page=True, path=screenshots / 'compact.png')
    mobile.locator('#insert-draft').click()
    assert mobile.locator('#request').input_value() == prompt
    assert not writes, writes
    mobile.close()
    print('PASS: plugin → review as text → explicit insert; filter, drafts, mobile; zero project launches or agent calls.')


def verify_resolution(browser, url):
    page = browser.new_page(viewport={'width': 1400, 'height': 850})
    page.set_default_timeout(6500)
    page.goto(url)
    source = page.locator('.selection-source:not([disabled])')
    source.wait_for()
    # Hold the real response until the preview has echoed the tree click.
    # This catches a duplicate lookup independently of machine speed.
    page.evaluate("""() => {
      const original = window.fetch;
      window.lookups = 0;
      const gate = new Promise(resolve => { window.release = resolve; });
      window.fetch = async (url, opts) => {
        if (url !== '/api/resolve') return original(url, opts);
        window.lookups++;
        const response = await original(url, opts);
        await gate;
        return response;
      };
      addEventListener('message', event => {
        if (event.data?.type === 'fronteditor:select' && event.data.selection?.selector === '#nav-team')
          window.echoed = true;
      });
    }""")
    page.locator('.tree-row[data-selector="#nav-team"]').click()
    page.wait_for_function('window.echoed')
    assert page.evaluate('window.lookups') == 1
    page.evaluate('window.release()')
    source.wait_for()
    assert source.text_content().startswith('public/demo/index.html:')
    # Updating only source annotations must refresh the existing selection,
    # even with the same selector, visible text and sanitized HTML.
    button = page.frame_locator('#preview').locator('#nav-team')
    button.evaluate("""node => {
      node.dataset.feSource = 'public/demo/atelier.js';
      node.dataset.feLine = '2';
    }""")
    source.filter(has_text='public/demo/atelier.js:2').wait_for()
    button.evaluate("node => { node.dataset.feLine = '3'; }")
    source.filter(has_text='public/demo/atelier.js:3').wait_for()
    assert page.evaluate('window.lookups') == 3
    # Reload must start a fresh lookup, not reuse an old result or stall.
    page.locator('#refresh').click()
    source.filter(has_text='public/demo/index.html:').wait_for()
    assert page.evaluate('window.lookups') == 4
    # A is cancelled while waiting on its response. B must submit immediately
    # and keep its button disabled until B, not A, has completed.
    page.evaluate("""() => {
      const original = window.fetch;
      window.manual = [];
      window.fetch = async (url, opts) => {
        const response = await original(url, opts);
        if (url !== '/api/resolve' || !JSON.parse(opts.body).source) return response;
        const data = await response.json();
        await new Promise(resume => manual.push(resume));
        return {ok: response.ok, json: async () => data};
      };
    }""")
    submit = page.locator('#source-form [type=submit]')
    for request in [1, 2]:
        source.click()
        page.locator('#source-path').fill('public/demo/atelier.js')
        page.locator('#source-line').fill(str(request))
        assert submit.is_enabled(), 'new dialog still blocked by the previous submission'
        submit.click()
        page.wait_for_function(f'window.manual.length === {request}')
        if request == 1:
            page.locator('#source-dialog').get_by_role('button', name='Annuler').click()
            page.locator('.tree-row[data-selector="#nav-settings"]').click()
            source.filter(has_text='public/demo/index.html:').wait_for()
    expected = source.text_content()
    page.evaluate('window.manual[0]()')
    assert submit.is_visible() and submit.is_disabled(), 'stale response changed the new dialog'
    assert source.text_content() == expected
    page.evaluate('window.manual[1]()')
    source.filter(has_text='public/demo/atelier.js:2').wait_for()
    assert not submit.is_visible()
    # The 120-row cap applies to visible elements. Avoid reading layout for
    # thousands of elements which cannot enter the tree.
    button.evaluate("""node => {
      const root = document.createElement('div');
      for (let i = 0; i < 250; i++) {
        const control = document.createElement('button');
        control.id = 'extra-' + i;
        control.hidden = i < 3;
        control.textContent = 'Bouton ' + i;
        if (i === 240) control.getBoundingClientRect = () => {
          node.dataset.readPastLimit = 'yes';
          return new DOMRect();
        };
        root.append(control);
      }
      document.body.prepend(root);
    }""")
    page.locator('.tree-row[data-selector="#extra-122"]').wait_for()
    assert page.locator('.tree-row[data-selector^="#extra-"]').count() == 120
    assert button.get_attribute('data-read-past-limit') is None

    page.close()
    print('PASS: lookup deduplication, source updates, reload, overlapping dialogs and visibility cap.')


def verify_history(browser, url):
    # Simulate provider replies only in this test. Never dispatch a real request.
    page = browser.new_page()
    page.set_default_timeout(6500)
    calls = []

    def fixture(route):
        path = route.request.url.split('/api/')[-1]
        if path == 'config':
            response = route.fetch()
            route.fulfill(response=response, json={**response.json(), 'agentAvailable': True})
        elif path == 'agent':
            calls.append(route.request.post_data_json['message'])
            if len(calls) == 1:
                route.fulfill(status=503, json={'error': 'Indisponible'})
            else:
                route.fulfill(json={'reply': 'Réponse de test'})
        elif path == 'resolve':
            route.continue_()
        else:
            route.abort()

    page.route('**/api/**', fixture)
    page.goto(url)
    request = page.locator('#request')
    request.fill('Exemple')
    page.locator('#send').click()
    page.locator('.message.error').wait_for()
    assert request.input_value() == 'Exemple'
    request.fill('Garder')
    page.locator('#history-tab').click()
    page.locator('.history-entry summary').first.click()
    page.get_by_role('button', name='Réutiliser').click()
    assert request.input_value() == 'Garder\nExemple' and calls == ['Exemple']
    page.locator('#send').click()
    page.locator('.message.assistant').wait_for()
    page.reload()
    page.locator('.tree-row[aria-current="true"]').first.wait_for()
    assert request.input_value() == '' and calls == ['Exemple', 'Garder\nExemple']
    page.close()
    print('PASS: history reuse, restore on simulated error and clear after simulated success.')


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument('--baseline', type=Path)
    parser.add_argument('--screenshots', type=Path)
    args = parser.parse_args()
    with sync_playwright() as pw:
        browser = pw.chromium.launch(executable_path=os.environ.get('CHROMIUM'))
        try:
            if args.baseline:
                with editor(args.baseline) as url:
                    print('before:', json.dumps(measure(browser, url)))
            with editor(ROOT) as url:
                current = measure(browser, url)
                print('after:', json.dumps(current))
                assert all(r['added'] == 0 for r in current['runs'])
                verify(browser, url, args.screenshots)
                verify_resolution(browser, url)
                verify_history(browser, url)
        finally:
            browser.close()


if __name__ == '__main__':
    main()
