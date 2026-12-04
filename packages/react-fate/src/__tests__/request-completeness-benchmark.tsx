import { clientRoot, createClient, view } from '@nkzw/fate';
import { useLayoutEffect } from 'react';
import { flushSync } from 'react-dom';
import { createRoot } from 'react-dom/client';
import { FateClient } from '../context.tsx';
import { useRequest } from '../useRequest.tsx';
import { useView } from '../useView.tsx';

type Task = { __typename: 'Task'; done: boolean; id: string; title: string | null };
type Project = { __typename: 'Project'; id: string; tasks: Array<Task> };
const projectView = view<Project>()({ tasks: { done: true, id: true, title: true } });
const taskView = view<Task>()({ title: true });
const roots = { project: clientRoot<Project, 'Project'>('Project') };
const request = { project: { id: 'inbox', view: projectView } };
const titlePath = new Set(['title']);
const membershipPath = new Set(['tasks.id']);

function ProjectStatus() {
  const result = useRequest<typeof request, typeof roots>(request, { mode: 'cache-only' });
  return <span>{result?.project?.id ?? 'missing'}</span>;
}

async function benchmark(recordCount: number, sampleCount: number) {
  const client = createClient({
    roots,
    types: [
      { fields: { tasks: { array: true, listOf: 'Task' } }, type: 'Project' },
      { type: 'Task' },
    ],
  });
  const tasks = Array.from({ length: recordCount }, (_, i) => ({
    done: false,
    id: String(i),
    title: 'Initial',
  }));
  client.write(
    'Project',
    { id: 'inbox', tasks },
    new Set(['tasks.done', 'tasks.id', 'tasks.title']),
  );
  const forward = tasks.map(({ id }) => ({ id }));
  const reverse = [...forward].reverse();
  const firstTask = client.ref<Task>('Task', '0', taskView);

  let onTitleCommit: (() => void) | undefined;
  function TaskTitle() {
    const { title } = useView(taskView, firstTask);
    useLayoutEffect(() => onTitleCommit?.(), [title]);
    return <output>{title}</output>;
  }
  const mount = document.getElementById('mount')!;
  const root = createRoot(mount);
  try {
    flushSync(() =>
      root.render(
        <FateClient client={client}>
          <ProjectStatus />
          <TaskTitle />
        </FateClient>,
      ),
    );
    const status = mount.querySelector('span')!;
    const output = mount.querySelector('output')!;
    if (status.textContent !== 'inbox' || output.textContent !== 'Initial') {
      throw new Error('Project failed to mount');
    }

    let version = 0;
    async function measure(
      options: {
        beforeSample?: () => void;
        beforeTitleWrite?: (iteration: number) => void;
        nullableTitle?: boolean;
      } = {},
    ) {
      const values: Array<number> = [];
      for (let i = 0; i < 30 + sampleCount; i++) {
        await new Promise<void>((resolve) => requestAnimationFrame(() => resolve()));
        options.beforeSample?.();
        const title = options.nullableTitle && i % 2 === 0 ? null : String(++version);
        const committed = Promise.withResolvers<void>();
        onTitleCommit = committed.resolve;
        const start = performance.now();
        options.beforeTitleWrite?.(i);
        client.write('Task', { id: '0', title }, titlePath);
        await committed.promise;
        const elapsed = performance.now() - start;
        if (output.textContent !== (title ?? '') || status.textContent !== 'inbox') {
          throw new Error(
            `Expected title ${title} and project inbox, got ${output.textContent} and ${status.textContent}`,
          );
        }
        if (i >= 30) {
          values.push(elapsed);
        }
      }
      const sorted = [...values].sort((a, b) => a - b);
      return {
        p50: sorted[Math.ceil(sorted.length * 0.5) - 1],
        p95: sorted[Math.ceil(sorted.length * 0.95) - 1],
        values,
      };
    }
    const scalarEdit = await measure();
    const nullableEdit = await measure({ nullableTitle: true });
    const afterCollection = await measure({ beforeSample: () => client.gc() });
    const unrelatedRecord = await measure({
      beforeTitleWrite: (i) => {
        client.write('Project', { id: 'other', tasks: i % 2 ? [] : [{ id: '0' }] }, membershipPath);
      },
    });
    const reorderTasks = await measure({
      beforeTitleWrite: (i) => {
        client.write('Project', { id: 'inbox', tasks: i % 2 ? forward : reverse }, membershipPath);
      },
    });
    return {
      elapsedToCommitMs: {
        afterCollection,
        nullableEdit,
        reorderTasks,
        scalarEdit,
        unrelatedRecord,
      },
      recordCount,
      sampleCount,
    };
  } finally {
    root.unmount();
  }
}

const params = new URLSearchParams(location.search);
const output = document.querySelector('pre')!;
try {
  output.textContent = JSON.stringify(
    await benchmark(Number(params.get('records')), Number(params.get('samples'))),
  );
  output.dataset.status = 'done';
} catch (error) {
  output.textContent = error instanceof Error ? (error.stack ?? error.message) : String(error);
  output.dataset.status = 'error';
}
