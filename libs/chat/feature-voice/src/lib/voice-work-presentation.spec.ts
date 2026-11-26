import { expect, it } from 'vitest';
import { deliveryLabels } from './voice-work-presentation';
it('keeps new processing acceptance distinct from historical v1 visibility', () => {
  expect(deliveryLabels.submitted).toBe('chat.voiceConversationView.routing.submitted');
  expect(deliveryLabels.visible).toBe('chat.voiceConversationView.routing.visible');
  expect(deliveryLabels.submitted).not.toBe(deliveryLabels.visible);
});
