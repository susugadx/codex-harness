import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import type { CheckSpec } from '../scripts/lib/check-plan.mjs';

// 同じ案件の処理を、個人用ハーネスのない環境でも直接呼べるようにする。
function site(destination?: string) {
  const pages = new Map<string, string>();
  return {
    build() {
      const guide = destination ? `<a href="${destination}">開園日</a>` : '';
      pages.set('index.html', `<h1>星の庭</h1>${guide}`);
      if (destination) pages.set('days.html', '<h1>土曜開園</h1>');
    },
    heading() {
      assert.match(pages.get('index.html') ?? '', /<h1>星の庭<\/h1>/);
    },
    links() {
      const link = pages.get('index.html')?.match(/<a href="([^"]+)">開園日<\/a>/);
      assert.ok(link);
      assert.equal(pages.get(link[1]), '<h1>土曜開園</h1>');
    },
  };
}

function bookings() {
  const db = new DatabaseSync(':memory:');
  return {
    prepare() {
      db.exec('CREATE TABLE visits (slot TEXT PRIMARY KEY)');
    },
    reserve() {
      db.prepare('INSERT INTO visits VALUES (?)').run('sat');
      assert.equal(db.prepare('SELECT slot FROM visits').get()?.slot, 'sat');
    },
    duplicate() {
      assert.throws(() => db.prepare('INSERT INTO visits VALUES (?)').run('sat'), /UNIQUE constraint failed/);
      assert.equal(db.prepare('SELECT count(*) AS n FROM visits').get()?.n, 1);
    },
    close() {
      db.close();
      assert.equal(db.isOpen, false);
    },
  };
}

test('単独利用でサイトの初版とリンク追加後の失敗・修復を確認する', () => {
  const initial = site();
  initial.build();
  initial.heading();
  for (const path of ['missing.html', 'days.html']) {
    const page = site(path);
    page.build();
    page.heading();
    if (path === 'missing.html') assert.throws(page.links, assert.AssertionError);
    else page.links();
  }
});

test('単独利用で DB 準備の衝突後に新しい DB で登録と重複拒否を確認する', () => {
  for (const conflict of [true, false]) {
    const app = bookings();
    try {
      if (conflict) app.prepare();
      const started: string[] = [];
      function run() {
        started.push('prepare');
        app.prepare();
        started.push('reserve');
        app.reserve();
        started.push('duplicate');
        app.duplicate();
      }
      if (conflict) {
        assert.throws(run, /table visits already exists/);
        assert.deepEqual(started, ['prepare']);
      } else {
        run();
        assert.deepEqual(started, ['prepare', 'reserve', 'duplicate']);
      }
    } finally {
      app.close();
    }
  }
});

function check(id: string, needs: string[], run: () => void) {
  return { id, required: true, needs, run };
}

type Step = CheckSpec & { run: () => void };

async function inspect(steps: Step[], required: string[]) {
  const { planChecks, executeChecks } = await import('../scripts/lib/check-plan.mjs');
  const plan = planChecks(steps, required);
  const operations = new Map(steps.map(step => [step.id, step.run]));
  const started: string[] = [];
  const results = await executeChecks(plan, ({ id }) => {
    started.push(id);
    const run = operations.get(id);
    assert.ok(run);
    try {
      run();
      return { id, state: 'passed' };
    } catch (error) {
      if (error instanceof assert.AssertionError) return { id, state: 'failed' };
      throw error;
    }
  });
  return { started, states: results.map(row => [row.id, row.state]) };
}

function definitions(page: ReturnType<typeof site>) {
  return [check('heading', ['build'], page.heading), check('build', [], page.build)];
}

test('共通入口で追加した必須リンク検査の定義漏れを起動前に拒否する', async () => {
  const page = site('days.html');
  await assert.rejects(inspect(definitions(page), ['build', 'heading', 'links']), /必須検査の定義がありません: links/);
});

test('段階導入でサイトの初版とリンク追加後の失敗・修復を確認する', async () => {
  const initial = site();
  const first = await inspect(definitions(initial), ['build', 'heading']);
  assert.deepEqual(first.states, [['build', 'passed'], ['heading', 'passed']]);

  const required = ['build', 'heading', 'links'];
  for (const path of ['missing.html', 'days.html']) {
    const page = site(path);
    const result = await inspect([...definitions(page), check('links', ['build'], page.links)], required);
    assert.deepEqual(result.started, required);
    assert.deepEqual(result.states, [['build', 'passed'], ['heading', 'passed'],
      ['links', path === 'days.html' ? 'passed' : 'failed']]);
  }
});

test('段階導入で DB 準備の失敗時は後続を起動せず、再開時は新しい DB で検証する', async () => {
  const required = ['prepare', 'reserve', 'duplicate'];
  for (const conflict of [true, false]) {
    const app = bookings();
    try {
      if (conflict) app.prepare();
      const result = await inspect([
        check('duplicate', ['reserve'], app.duplicate),
        check('reserve', ['prepare'], app.reserve),
        check('prepare', [], app.prepare),
      ], required);
      if (conflict) {
        assert.deepEqual(result.started, ['prepare']);
        assert.deepEqual(result.states, [['prepare', 'unconfirmed'], ['reserve', 'not-run'], ['duplicate', 'not-run']]);
      } else {
        assert.deepEqual(result.started, required);
        assert.deepEqual(result.states, [['prepare', 'passed'], ['reserve', 'passed'], ['duplicate', 'passed']]);
      }
    } finally {
      app.close();
    }
  }
});
