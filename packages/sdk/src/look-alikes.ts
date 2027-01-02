/**
 * The letters and digits of other scripts that are taken for a letter One Brain's own words are
 * spelled with: "One Brain", "onebrain-message", "your user", "your orchestrator", "system-reminder"
 * and the other words for a sender (tags.ts). Which sign looks like which is Unicode's own list,
 * confusables.txt of Unicode 18.0.0 (2026-08-06; its license is in LICENSE-unicode.txt): the letters and digits that it takes for one of
 * these letters, small or capital, with a stroke or a mark too, or for a plain sign that tags.ts
 * reads as one (0 as o, 3 as e, `@` as a, l as i). Coptic, Hebrew, Arabic, Georgian and the rest
 * are in it, each sign by its number in hex: few fonts show them all, and some are written from
 * the right. 552 signs.
 *
 * A letter stands under our letter, and a digit under our digit for it where we have one. A sign
 * that is no letter, no digit and no mark has no row, such as a circle for o or a bar for i: it may
 * stand between two letters of a word, and a letter may not. Nor has one that NFKD already makes
 * the same letter of, or that tags.ts read as another letter of ours before (`ALSO`). A Node from
 * before this Unicode does not know the newest letters and takes them for signs that nobody sees:
 * tags.ts reads a text with one of them a second time, with the letter that it has here.
 *
 * It is read to look for our words only. A name or a text in these scripts is said and shown as it
 * was typed. `scripts/messages/look-alikes.ts` writes this file from Unicode's two files, and
 * beside it the list of every sign that has no row, with the reason
 * (`packages/sdk/test/look-alikes-list.ts`).
 */
export const LOOK_ALIKES: Record<string, string> = {
  0: '665 6f5 7c0 966 9e6 a66 ae6 b66 be6 c66 ce6 d66 e50 ed0 1040 17e0 1a80 1a90 3007 114d0 118e0 11de0 16e80 1e140 1e2f0',
  1: '661 6f1 a830 10320 10cfa 11de1 1d377 1e141 1e8c7 1ed01',
  3: '969 ae9',
  4: '16e82',
  8: '9ea a6a 1e8cb',
  9: '9ed a67 b68 d6d 1e2f2',
  a: '251 391 3b1 410 430 13aa 13ce 15c5 a4ee ab64 ab9e 102a0 118af 16f40 1df40 1df41 1df5a 1df6a',
  b: '180 182 183 184 222 223 253 392 411 412 42c 462 463 48c 48d 7d5 13cf 13f4 1472 1473 15af 15f7 2c82 a4d0 a557 a589 a7b4 10282 102a1 10301 1031a 1031c 169fe 16eb6',
  c: '23c 3f2 421 441 4aa 4ab 1004 105a 13df 1c83 1d04 2ca4 2ca5 a4da abaf 102a2 10302 10415 1043d 1051b 118e9 118f2',
  d: 'd0 110 111 189 18b 18c 256 257 501 13a0 13e7 146f 15de 15ea a4d2 a4d3 1018b 1df2d',
  e: '1b7 21c 246 247 395 415 417 435 498 4bd 4bf 4e0 545 13ac 1702 1c95 2c9c 2cc4 2ccc 2d39 a4f0 a5cb a76a a7ab a8f6 ab32 10286 118a6 118ae 118ca 16f3b 1df81',
  f: '191 192 284 3dc 584 7d3 15b4 1d6e 1e9d a4dd a798 a799 ab35 10287 102a5 10525 118a2 118c2',
  g: '18d 1e4 1e5 260 261 50c 581 13c0 13f3 1d83 2cca 2ccb a4d6 a76e a76f 118ac 118cc 118d6 169c1 1df45',
  h: '126 127 266 397 41d 45b 4a2 4ba 4bb 4c7 4c9 570 10b9 13bb 13c2 13f2 157c 2c67 2c8e a4e7 a695 102cf 1df32 1df46 1df47',
  i: '131 142 196 197 19a 1c0 268 269 26a 26b 26d 399 3b9 406 456 4c0 4cf 582 5d5 5df 627 673 7ca 13a5 16c1 16c5 16d0 1d7b 1d7c 2c92 2c93 2d4a 2d4f a4f2 a56f a647 a781 a7ae a7fe ab75 1028a 10309 1050e 10926 10c3e 10ca5 118c3 11dda 16ae4 16d63 16eaa 16f28 1df6e',
  m: '271 39c 3fa 41c 4cd 560 13b7 15f0 16d6 1d6f 2c98 a4df ab51 102b0 10311 10c21 11700 118e3 1df4a 1df4b 1df4c',
  n: '14b 19d 19e 272 273 39d 3b7 572 578 57c 1d70 2c9a a4e0 10513 11abe 1df4d 1df4e 1df4f',
  o: 'd8 f8 19f 275 398 39f 3b8 3bf 3c3 3ed 41e 43e 472 473 4e8 4e9 555 585 5e1 629 647 6be 6c1 6c3 6d5 6ff 7cb 840 b20 d20 1010 101d 10d7 10ff 110b 11bc 12d0 1340 13a4 13be 13eb 1a32 1a45 1c82 1cbf 1d0f 1d11 2c90 2c91 2c9e 2c9f 2d31 2d41 2d54 a4f3 a6a2 a74a a74b ab3d ab3e ab74 ab8e abbb 10292 102ab 1030f 10404 1042c 104c2 104ea 10516 1051e 1092c 10c17 10d07 11116 11124 118b5 118c8 118d7 1699b 16ae9 1df3c',
  p: 'fe 1a5 1bf 3a1 3c1 3f8 420 440 13e2 146d 1d7d 2ca2 2ca3 2cce 2ccf a4d1 10295',
  r: '1a6 24c 24d 27c 27d 433 13a1 13d2 1587 1d26 1d72 2c85 a4e3 ab47 ab48 ab81 104b4 16a19 16f35 1df37',
  s: '1bc 1bd 282 405 455 54f 586 d1f 10bd 10fd 13d5 13da 1cbd 1d74 a4e2 a576 a731 a7c5 abaa 10296 10420 10448 118bb 118c1 16ad6 16f3a',
  t: '166 167 1ab 1ad 1ae 23e 3a4 422 4ac 7e0 13a2 13bf 1d75 2ca6 3112 4e05 a4d4 a50b a68c 10297 102b1 10315 118bc 16f0a 1d373',
  u: '244 28b 3c5 45f 54d 57d 1200 13cc 144c 1d1c 1d7e a4f4 a79f ab4e ab52 ab9c 104ce 104f6 118b8 118d8 16f42 1df39',
  y: '1b4 24e 24f 263 28f 3a5 3b3 423 443 4ae 4af 4b0 4b1 7cc 10e7 13a9 13bd 1d8c 1eff 2ca8 2ca9 311a 4e2b a4ec a6b2 ab5a 102b2 10c20 118a4 118c4 118dc 16f43 1df31 1df55',
};

/**
 * The signs that have two readings, each under the plain sign that the list takes it for: tags.ts
 * reads a text with one of them a second time, with each of them as that one. A mark of the list,
 * which nobody sees between two letters and which a name is said with. And a sign that tags.ts
 * read as another letter of ours before and still reads so the first time: the long s, an s to
 * NFKD and an f to the list, the Greek capital U+03F9, a C to the list and an o as the sigma that
 * NFKD makes of it, and the Cyrillic ghe with a stroke, an f in the first table of tags.ts and an
 * r to the list.
 */
export const ALSO: Record<string, string> = {
  8: 'b03 11445',
  c: '3f9',
  f: '17f',
  o: 'c02 c82 d02 d82 1bea 11302',
  r: '493',
};
