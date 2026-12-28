# isthatcat

[![test](https://github.com/sujal-taneja/isthatcat/actions/workflows/test.yml/badge.svg?branch=main)](https://github.com/sujal-taneja/isthatcat/actions/workflows/test.yml)

play [skribbl.io](https://skribbl.io) without leaving your terminal, in the same rooms as people in a browser.

an unofficial client, made for fun and to learn how tuis and live multiplayer games work. you play by hand: no bots, no auto-guessing, no auto-drawing, no ads or money involved.

never played the original? try that first, it's great.

![drawing a cat in the terminal while someone guesses in a browser](demo.gif)

*same room: this in kitty on the left, the skribbl.io website on the right. both sides were scripted for the demo.*

## run

needs node 22.18+ and git, on linux or macos.

```bash
npx github:sujal-taneja/isthatcat
```

that opens the home screen. you can also skip it:

```bash
npx github:sujal-taneja/isthatcat yourname                              # random public room
npx github:sujal-taneja/isthatcat yourname "https://skribbl.io/?CODE"   # a friend's room
npx github:sujal-taneja/isthatcat yourname --new                        # your own private room
```

to work on it, clone the repo, run `npm install`, then `node src/isthatcat.ts`.

kitty and ghostty show the drawing as a real image. other truecolor terminals get coloured blocks, and `BLOCKS=1` forces them.

your name, language and look are remembered in `~/.config/isthatcat.json`.

## drawing

| input | does |
| --- | --- |
| drag | draw |
| `p` `e` `f` | pen, eraser, fill |
| right-drag | erase with any tool |
| middle-click | pick up a colour from the canvas |
| scroll, `[` `]`, up / down | brush size |
| click a colour, left / right | switch colour |
| `u` `x` | undo, clear |
| `t` | chat |
| `esc` twice | leave the room |

## commands

| command | does |
| --- | --- |
| `/like`, `/dislike` | rate the drawing |
| `/save` | save the drawing as a png |
| `/mute name` | hide or unhide someone's chat |
| `/kick name` | vote to kick, or kick if it's your room |
| `/copy` | copy the room link |
| `/bell` | your-turn sound on or off |
| `/next` | find another public room |
| `/leave` | back to the home screen |

in your own room:

| command | does |
| --- | --- |
| `/set time 60` | change a setting, `/set` lists them all |
| `/words cat, dog, ...` | custom words, 10 or more |
| `/start`, `/end` | start or end the game |
| `/ban name` | ban someone |

up and down recall what you typed. page up, page down and scroll move through chat.

## limits

- no way to report players yet, use the website for that
- avatars are picked by number, since the terminal can't show them
- skribbl.io can change how it works at any time, which would break this

## how it works

- your strokes show up instantly and are sent in small batches. guesses wait for the server, since it decides who's right.
- the drawing is kept as a list of strokes, so undo just replays everything except the last one.
- in kitty and ghostty the canvas is sent as a real image, and mouse positions are read in pixels, so lines stay smooth.
- the screen redraws only when something changes, up to about 60 times a second.

## code

typescript, run directly by node while developing, and built to plain js when installed. `socket.io-client` is the only runtime dependency.

| file in `src` | what's in it |
| --- | --- |
| `isthatcat.ts` | starting up, joining and leaving rooms |
| `connection.ts` | talking to skribbl.io |
| `canvas.ts` | the drawing: pencil, fill, image formats |
| `screen.ts` | everything you see |
| `input.ts` | keys, mouse and commands |
| `state.ts` | what those share, and saved settings |

`npm run check` checks the types. `npm test` runs the tests against a pretend server, so they never touch skribbl.io.

## credits

[skribbler](https://github.com/Skribblers/skribbler) (gpl-3.0) showed how skribbl.io's connection works. this is gpl-3.0 too.
