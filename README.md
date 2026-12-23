# isthatcat

play [skribbl.io](https://skribbl.io) from your terminal, in the same room as friends in a browser.

unofficial, and not affiliated with skribbl.io. it's for playing by hand: no bots, no auto-guessing, no auto-drawing.

![guessing a cat in the terminal while it is drawn in a browser](demo.gif)

*same room: this in kitty on the left, the skribbl.io website on the right. sped up. the browser side was scripted for the demo.*

## run

needs node 22.18+ on linux or macos.

```bash
npm install
node src/isthatcat.ts                                   # home screen
node src/isthatcat.ts yourname                          # random public room
node src/isthatcat.ts yourname "https://skribbl.io/?CODE"   # a friend's room
node src/isthatcat.ts yourname --new                    # your own private room
```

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

`npm run check` checks the types.

## credits

[skribbler](https://github.com/Skribblers/skribbler) (gpl-3.0) showed how skribbl.io's connection works. this is gpl-3.0 too.
