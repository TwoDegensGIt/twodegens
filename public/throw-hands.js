// Both players share one articulated glove drawing. The second is mirrored
// by its parent, so the wrist pivots and finger extension stay synchronized.
const NS = 'http://www.w3.org/2000/svg';
const BEAT = 460;

export function moveArt(move) {
  const icon = document.createElementNS(NS, 'svg');
  const use = document.createElementNS(NS, 'use');
  use.setAttribute('href', '/throws.svg#' + move);
  icon.setAttribute('aria-hidden', 'true');
  icon.append(use);
  return icon;
}

function glove() {
  const svg = document.createElementNS(NS, 'svg');
  svg.setAttribute('viewBox', '0 0 244 196');
  svg.setAttribute('class', 'throw-glove');
  // Finger groups share an anchor on the palm. Each extends independently.
  svg.innerHTML = `
    <g stroke="#0b0923" stroke-width="5" stroke-linejoin="round" stroke-linecap="round" fill="var(--skin)">
      <path class="speed-lines" d="M-17 80L32 74M-40 107L5 103M-22 145L13 142" stroke="var(--skin)" opacity="0"/>
      <path d="M13 85L74 70 87 147 13 155Q-1 120 13 85Z" fill="#fff4db"/>
      <path d="M21 85L14 122M35 95L21 151M40 124L32 152" stroke="#b2a5c0" stroke-width="3"/>
      <path d="M57 76Q75 45 111 47L149 55 143 132Q121 166 59 143Z"/>
      <path fill="var(--shade)" stroke="none" d="M61 110Q96 147 142 123 128 162 62 141Z"/>
      <g class="fingers"></g>
      <path d="M66 84Q84 53 108 50L117 52 111 123Q94 140 70 124Z" stroke="none"/>
      <path d="M82 103q20 3 23 21" fill="none" stroke="var(--shade)" stroke-width="4"/>
      <g class="throw-thumb">
        <path d="M67 74Q75 44 93 39L128 41Q143 42 144 54 146 66 132 70L110 71Q115 83 101 92" />
        <path d="M78 60Q84 47 98 47L119 49" fill="none" stroke="#fff9e8" stroke-width="6"/>
        <path d="M121 56l1 8" stroke="var(--shade)" stroke-width="3"/>
      </g>
      <g transform="rotate(-10 49 114)">
        <rect x="27" y="68" width="43" height="90" rx="10" fill="#28224e"/>
        <path d="M34 78v62M62 80v65" stroke="var(--shade)" stroke-width="4"/>
        <path d="M55 89L34 117H46L40 138 64 107H51Z" fill="#ffd346" stroke-width="3"/>
      </g>
    </g>`;
  const fingers = svg.querySelector('.fingers');
  // Local x points toward the other player. A fingertip curves back under
  // the palm while the hand is closed.
  const digits = [0,1,2,3].map(i => {
    const digit = document.createElementNS(NS, 'g');
    const length = [104,115,100,78][i];
    digit.setAttribute('transform', 'translate(111 ' + (58 + i*23) + ')');
    digit.innerHTML = `
      <g class="straight">
        <path d="M-9 -12H${length-13}a13 13 0 0 1 0 26H-9" />
        <path d="M0 8H${length-15}q8 0 11-5" fill="none" stroke="var(--shade)" stroke-width="6"/>
        <path d="M24 -6H${length-16}" fill="none" stroke="#fff9e9" stroke-width="4"/>
        <path d="M${length*.55} 2v6" stroke="var(--shade)" stroke-width="3"/>
      </g>
      <g class="bent">
        <rect x="-3" y="-13" width="${[52,57,51,40][i]}" height="28" rx="13"/>
        <path d="M5 5Q14 12 ${[36,40,35,26][i]} 8" fill="none" stroke="var(--shade)" stroke-width="6"/>
        <path d="M25 -7h${i===3?1:8}" stroke="#fff9ea" stroke-width="5"/>
      </g>`;
    fingers.prepend(digit);
    return digit;
  });
  function pose(move, progress) {
    const paper = move === 'paper';
    const angles = paper ? [-10,-2,6,15] : [-17,12];
    digits.forEach((digit, i) => {
      const n = move === 'rock' || i >= angles.length ? 0 : Math.min(1, Math.max(0,progress*1.3-i*.1));
      const [extended, curled] = digit.children;
      extended.style.display = n ? '' : 'none';
      extended.setAttribute('transform', 'rotate(' + (angles[i] || 0)*n + ') scale(' + (.37+.63*n) + ' 1)');
      curled.style.display = n < .55 ? '' : 'none';
      curled.setAttribute('transform','translate(0 '+ n*9 +') scale('+(1-n*.55)+' 1)');
    });
    const angle = paper ? -59 : move === 'scissors' ? 53 : 0;
    svg.querySelector('.throw-thumb').setAttribute('transform','rotate(' + angle*progress + ' 82 71)');
  }
  pose('rock', 1);
  return { svg, pose };
}

export function mountHands(host, reduced) {
  const hands = [glove(),glove()];
  const wrists = hands.map(({svg}, i) => {
    const side = document.createElement('div');
    side.className = 'throw-side ' + (i ? 'right' : 'left');
    side.append(svg);
    host.append(side);
    return svg;
  });
  const vs = document.createElement('b');
  vs.className = 'throw-vs';
  vs.textContent = 'VS';
  host.append(vs);
  let frame;
  let resolveThrow;
  return {
    play(result, seats, status) {
      vs.hidden = true;
      const thrown = new Promise(resolve => { resolveThrow = resolve; });
      let lastBeat = -1;
      const start = performance.now();
      const draw = now => {
        const elapsed = reduced.matches ? 4*BEAT : now-start;
        const beat = Math.max(0, Math.min(3,elapsed/BEAT));
        const count = Math.floor(beat);
        if (count !== lastBeat) {
          lastBeat = count;
          if (!reduced.matches) {
            const word = document.createElement('strong');
            word.textContent = ['Rock', 'Paper', 'Scissors', 'Shoot!'][count];
            status.replaceChildren(word);
          }
          if (count === 3) resolveThrow();
        }
        const lift = Math.sin(Math.PI * beat) ** 2;
        const snap = Math.min(1,Math.max(0,(elapsed - 3*BEAT + 90) / 200));
        const extension = 1 - (1-snap)**3;
        const follow = Math.sin(snap*Math.PI);
        wrists.forEach((wrist,i) => {
          const move = result.moves[seats[i]];
          hands[i].pose(move,extension);
          wrist.querySelector('.speed-lines').setAttribute('opacity', follow);
          const reach = move === 'rock' ? 21 : 0;
          const x = 13 + (reach-13)*extension - lift*6 + follow*4;
          wrist.style.transform = 'translate(' + x + '%, ' + (-lift*16+follow*4) +
            '%) rotate(' + (-lift*28+follow*9) + 'deg)';
        });
        if (snap<1) frame = requestAnimationFrame(draw);
      };
      draw(start);
      return thrown;
    },
    dispose() { cancelAnimationFrame(frame); resolveThrow?.(); },
  };
}
