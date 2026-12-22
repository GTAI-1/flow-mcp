import assert from 'node:assert/strict';
import test from 'node:test';
import { LocalCore, shapes } from '../dist/core.js';
import { openProject } from '../dist/flow.js';

const projectId = '12345678-1234-4234-8234-123456789abc';

test('opening a project requires a UUID, not an arbitrary URL', async () => {
  assert.equal(shapes.open_project.project_id.safeParse(projectId).success, true);
  for (const value of ['https://example.com', '../project', '']) {
    assert.equal(shapes.open_project.project_id.safeParse(value).success, false);
    await assert.rejects(openProject(value), /Invalid Flow project ID/);
  }
});

test('opening an existing project refuses while generations are queued or running', async () => {
  for (const status of ['queued', 'running']) {
    const core = new LocalCore();
    core.queue.list = () => [{ status }];
    await assert.rejects(core.open_project({ project_id: projectId }));
  }
});
