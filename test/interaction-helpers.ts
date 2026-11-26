import { startInteraction, type Interaction, type PausedInteraction } from '../src/index.ts';

export const pauseAndContinue = (
  mode: string,
  portable: (snapshot: PausedInteraction | undefined) => PausedInteraction,
) => {
  return (i: Interaction): Interaction => {
    const snapshot = i.pause();
    if (mode === 'in-process') {
      i.resume();
      return i;
    }
    return startInteraction({ resume: portable(snapshot) });
  };
};
