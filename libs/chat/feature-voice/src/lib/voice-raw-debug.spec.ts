import { TestBed } from '@angular/core/testing';
import type { VoiceDebugEntry } from '@pi-kit/protocol';
import { VoiceRawDebug } from './voice-raw-debug';

const base: VoiceDebugEntry = { sessionId: 'session', turnId: 'turn', source: 'microphone', steps: [] };

it('shows an expandable transcript trace with distinct selection, dispatch, and receipt stages', () => {
  const fixture = TestBed.createComponent(VoiceRawDebug);
  fixture.componentRef.setInput('entry', {
    ...base,
    steps: [
      { stage: 'selection', decision: 'emitted', tool: 'resolveWorkRequest' },
      { stage: 'target', status: 'verified', targetName: 'Work Thread' },
      { stage: 'dispatch', action: 'sendWorkMessage', args: { text: 'Create <b>note</b>' } },
      { stage: 'reply', status: 'queued', result: 'Received' },
    ],
  } satisfies VoiceDebugEntry);
  fixture.detectChanges();
  const host = fixture.nativeElement as HTMLElement;
  const details = host.querySelector<HTMLDetailsElement>('details')!;
  expect(details.open).toBe(false);
  expect(details.querySelector('summary')?.textContent).toContain('Raw / Debug');
  expect([...details.querySelectorAll('[data-stage]')].map((row) => row.getAttribute('data-stage'))).toEqual([
    'selection',
    'target',
    'dispatch',
    'reply',
  ]);
  expect(details.querySelector('pre')?.textContent).toContain('Create <b>note</b>');
  expect(details.querySelector('pre b')).toBeNull();
  expect(details.querySelector('[data-stage="reply"]')?.textContent).toContain('queued');
  expect(details.textContent).not.toContain('No host dispatch observed');
});

it('shows a specific rejection before dispatch and an actual host refusal as a reply', () => {
  const fixture = TestBed.createComponent(VoiceRawDebug);
  fixture.componentRef.setInput('entry', {
    ...base,
    steps: [
      { stage: 'modelCall', call: 1, tool: 'sendWorkMessage', json: '{"text":"Hallo"}' },
      { stage: 'noDispatch', reason: 'evidenceOverlapsMessage' },
      { stage: 'functionResult', call: 1, tool: 'sendWorkMessage', json: '{"status":"instructionRequired"}' },
    ],
  } satisfies VoiceDebugEntry);
  fixture.detectChanges();
  const host = fixture.nativeElement as HTMLElement;
  expect(host.textContent).toContain('No host dispatch observed');
  expect(host.textContent).toContain('evidenceOverlapsMessage');
  expect(host.querySelector('[data-stage="modelCall"] pre')?.textContent).toContain('"text": "Hallo"');
  expect(host.querySelector('[data-stage="functionResult"] pre')?.textContent).toContain('instructionRequired');
  expect(host.querySelector('[data-stage="reply"]')).toBeNull();
  fixture.componentRef.setInput('entry', {
    ...base,
    steps: [
      { stage: 'dispatch', action: 'sendWorkMessage', args: {} },
      { stage: 'reply', status: 'unavailable', reason: 'ACCESS_DENIED' },
    ],
  } satisfies VoiceDebugEntry);
  fixture.detectChanges();
  expect(host.querySelector('[data-stage="reply"]')?.textContent).toContain('ACCESS_DENIED');
  expect(host.textContent).not.toContain('No host dispatch observed');
});
