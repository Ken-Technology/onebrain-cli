/** What a sender is told, by the tool and in a terminal, when secrets in its text were masked. */
export const maskedLine = (masked: number): string =>
  `${masked === 1 ? '1 secret in your text was' : `${masked} secrets in your text were`} masked before it was sent.`;
