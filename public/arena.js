import { mountHands, moveArt } from './throw-hands.js';

// Presentation only. The chat card owns input, deadlines and all wallet actions.
export function createArena({ el, me, them, peer, sideOf, sol, games, closePanel }) {
  const reduced = matchMedia('(prefers-reduced-motion: reduce)');
  let current = null;
  let dismissed = null;

  function close() {
    const a = current;
    if (!a) return;
    current = null;
    dismissed = a.id;
    clearTimeout(a.timer);
    a.stage?.dispose();
    a.dialog.close();
    if (a.controls && a.slot.isConnected) a.slot.replaceWith(a.controls);
    a.dialog.remove();
  }

  function art(name) {
    const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
    const use = document.createElementNS(svg.namespaceURI, 'use');
    use.setAttribute('href', '/room-icons.svg#' + name);
    svg.setAttribute('aria-hidden', 'true');
    svg.append(use);
    return svg;
  }

  function player(m, seat) {
    const mine = seat === me();
    const node = el('div', 'arena-player ' + (mine ? 'home-side' : 'away-side'));
    const call = m.game === 'flip' ? sideOf(m, seat) : '';
    const glove = el('div', 'arena-glove');
    glove.setAttribute('aria-hidden', 'true');
    if (m.game === 'rps') {
      glove.className = 'arena-choice';
      glove.append(moveArt('hidden'));
    }
    node.append(glove, el('b', '', mine ? 'You' : peer));
    if (m.stake) node.append(el('strong', '', sol(m.stake)));
    node.append(el('span', '', call || 'Choosing'));
    return node;
  }

  function prop(game, index) {
    const wrap = el('div', 'arena-prop');
    if (game === 'flip') {
      const coin = el('div', 'arena-coin');
      coin.append(art('gold'), art('silver'));
      // A short stack of rims keeps the coin visible when it turns edge-on.
      for (let z = -6; z <= 6; z += 2) {
        const rim = el('i');
        rim.style.transform = 'translateZ(' + z + 'px)';
        coin.append(rim);
      }
      wrap.append(coin);
    } else if (game === 'dice') {
      const cube = el('div', 'arena-cube');
      for (const n of ['?', '42', '17', '93', '58', '26']) cube.append(el('b', '', n));
      wrap.append(cube);
    }
    wrap.style.setProperty('--direction', index ? -1 : 1);
    return wrap;
  }

  function open(m) {
    closePanel();
    const dialog = el('dialog', 'arena');
    dialog.setAttribute('aria-labelledby', 'arena-heading');
    const scene = el('div', 'arena-scene');
    const exit = el('button', 'arena-exit', 'Back to chat ×');
    exit.type = 'button';
    exit.onclick = close;
    dialog.oncancel = e => { e.preventDefault(); close(); };
    const heading = el('h2', '', games[m.game].label);
    heading.id = 'arena-heading';
    const pot = el('div', 'arena-pot');
    pot.append(el('b', '', 'Round ' + String(m.no).padStart(2, '0')),
      el('span', '', m.stake ? 'Pot ' + sol(2 * m.stake) : 'Free play'));

    const players = [player(m, me()), player(m, them())];
    const field = el('div', 'arena-field');
    const objects = el('div', 'arena-objects ' + m.game);
    objects.setAttribute('aria-hidden', 'true');
    if (m.game !== 'rps') objects.append(prop(m.game, 0));
    if (m.game === 'dice') objects.append(prop(m.game, 1));
    field.append(players[0], objects, players[1]);
    const status = el('div', 'arena-status');
    status.setAttribute('aria-live', 'polite');
    const dock = el('div', 'arena-dock');
    const payment = el('div', 'arena-payment');
    payment.setAttribute('aria-live', 'polite');
    const footer = el('div', 'arena-footer');
    footer.append(status, dock, payment);
    scene.append(pot, heading, field, footer);
    dialog.append(exit, scene);
    document.body.append(dialog);
    current = { id: m.id, dialog, players, objects, dock, status, payment, pot, field, seats: [me(), them()] };
    dialog.showModal();
    const round = current;
    // Load WebGL only for a playable round. Keep the lightweight CSS stage
    // when graphics acceleration is unavailable or the result arrived first.
    if (m.game === 'rps') {
      round.stage = mountHands(objects, reduced);
    } else import('./arena-3d.js').then(({ createStage }) => {
      if (round !== current || round.resolving) return;
      round.stage = createStage(objects, m.game, reduced);
      if (round.stage) {
        objects.classList.add('rendered');
        objects.querySelector('canvas').addEventListener('webglcontextlost', () => {
          if (current !== round || !round.stage) return;
          round.stage.dispose();
          round.stage = null;
          objects.classList.remove('rendered');
          if (round.finished) landFallback(round, round.latest);
        }, { once: true });
      }
    }).catch(error => console.warn('Using the lightweight duel view.', error));
    if (m.stake && !reduced.matches) {
      const sceneState = current;
      setTimeout(() => {
        if (current !== sceneState || sceneState.resolving) return;
        transfer(sceneState, 0, true);
        transfer(sceneState, 1, true);
      }, 550);
    }
  }

  // Sample a ballistic arc with a smaller rebound. The last rotation always
  // matches the server face. Dice show their actual values only on landing.
  function toss(a, m) {
    const height = Math.min(145, innerHeight * .16);
    [...a.objects.children].forEach((node, i) => {
      const dir = i ? -1 : 1;
      const frames = Array.from({ length: 81 }, (_, j) => {
        const t = j / 80;
        const u = t < .8 ? t / .8 : (t - .8) / .2;
        const y = -4 * u * (1 - u) * height * (t < .8 ? 1 : .085);
        const x = dir * Math.sin(t * Math.PI * 2) * 13;
        const spin = Math.min(1, t / .8);
        const rotation = m.game === 'flip'
          ? 'rotateX(' + (spin * (m.result.face === 'tails' ? 1620 : 1440)) + 'deg)'
          : 'rotateX(' + (spin * 1080) + 'deg) rotateY(' + (dir * spin * 720) + 'deg)';
        return { transform: 'translate3d(' + x + 'px,' + y + 'px,0) ' + rotation };
      });
      node.animate(frames, { duration: 1850, fill: 'forwards' });
    });
  }

  function transfer(a, side, towardPot = false) {
    const center = a.pot.getBoundingClientRect();
    const target = a.players[side].getBoundingClientRect();
    const dx = target.x + target.width / 2 - center.x - center.width / 2;
    const dy = target.y + target.height / 2 - center.y - center.height / 2;
    const beam = el('i', 'arena-beam');
    a.pot.append(beam);
    const frames = Array.from({ length: 41 }, (_, i) => {
      const t = i / 40;
      const y = dy * t - 4 * 65 * t * (1 - t);
      const angle = Math.atan2(dy - 260 * (1 - 2*t), dx);
      return {
        transform: 'translate(' + dx*t + 'px,' + y + 'px) rotate(' + angle + 'rad) scaleX(' + Math.sin(t*Math.PI) + ')',
        opacity: Math.sin(t*Math.PI),
      };
    });
    beam.animate(frames, { duration: towardPot ? 540 : 720, direction: towardPot ? 'reverse' : 'normal', easing: 'ease-in-out', fill: 'both' });
  }

  function showPayment(a) {
    const m = a.latest;
    if (!m.stake || !a.finished) return;
    const s = m.escrow?.settlement?.status;
    const type = m.result.winner ? 'Payout' : 'Refund';
    const amount = a.status.querySelector('span');
    if (amount && m.result.winner) amount.textContent = (s === 'paid' ? 'Winner’s share · ' : 'Estimated share · ') + sol(m.result.payout);
    const state = s === 'paid' ? 'confirmed' : !s || s === 'pending' ? 'pending' : 'unconfirmed · check chat';
    a.payment.textContent = (s === 'paid' && m.result.fee ? sol(m.result.fee) + ' fee · ' : '') + type + ' ' + state;
  }

  function finish(a, m) {
    if (current !== a || a.finished) return;
    a.finished = true;
    const r = m.result;
    const winner = a.seats.indexOf(r.winner);
    a.dialog.dataset.phase = 'finished';
    const title = winner < 0 ? 'Draw' : winner === 0 ? 'You win!' : peer + ' wins';
    const detail = m.game === 'flip' ? r.face
      : a.seats.map(seat => m.game === 'dice' ? r.rolls[seat] : r.moves[seat]).join(' vs ');
    a.status.replaceChildren(el('small', '', detail), el('strong', '', title));
    if (m.stake) {
      const payout = winner < 0 ? sol(m.stake) + ' back to each player' : 'Winner’s share · ' + sol(r.payout);
      a.status.append(el('span', '', payout));
    }
    if (winner >= 0) {
      a.players[winner].classList.add('victor');
      const trophy = art('trophy');
      trophy.classList.add('arena-winner');
      a.players[winner].prepend(trophy);
      a.players[1 - winner].classList.add('defeated');
      if (m.stake && !reduced.matches) transfer(a, winner);
    }
    a.players.forEach((p, i) => {
      const seat = a.seats[i];
      p.querySelector('span').textContent = m.game === 'flip' ? sideOf(m, seat)
        : m.game === 'dice' ? 'Rolled ' + r.rolls[seat] : r.moves[seat];
    });
    showPayment(a);
    a.timer = setTimeout(close, 4400);
  }

  async function reveal(a, m, verified) {
    a.dialog.dataset.phase = 'checking';
    a.dock.replaceChildren();
    a.status.textContent = 'Checking the result…';
    const valid = await verified(m);
    if (current !== a) return;
    if (!valid) {
      a.status.textContent = 'Result check failed. Review the round in chat.';
      return;
    }
    const animate = !reduced.matches;
    a.dialog.dataset.phase = 'rolling';
    a.status.textContent = { flip: 'Flipping…', dice: 'Rolling…', rps: 'Rock…' }[m.game];
    if (m.game === 'rps') {
      await a.stage.play(m.result, a.seats, a.status);
      if (current !== a) return;
    } else if (a.stage) a.stage.play(m.result, a.seats);
    else if (animate) toss(a, m);
    if (animate && m.game !== 'rps') {
      await new Promise(resolve => setTimeout(resolve, a.stage ? 1680 : 1450));
      if (current !== a) return;
    }
    if (m.game === 'rps') {
      a.players.forEach((player, i) => {
        const badge = player.querySelector('.arena-choice');
        badge.replaceChildren(moveArt(m.result.moves[a.seats[i]]));
        badge.classList.add('shown');
      });
    }
    if (!a.stage) landFallback(a, m);
    a.timer = setTimeout(() => finish(a, m), animate ? 440 : 0);
  }

  function landFallback(a, m) {
    if (m.game === 'flip') {
      if (m.result.face === 'tails') a.objects.firstChild.style.transform = 'rotateX(180deg)';
    } else {
      [...a.objects.children].forEach((node, i) => {
        const seat = a.seats[i];
        node.querySelector('b').textContent = m.result.rolls[seat];
      });
    }
  }

  function update(m, card, verified) {
    if (m.status === 'ready' && dismissed !== m.id && current?.id !== m.id) {
      close();
      open(m);
    }
    const a = current;
    if (!a || a.id !== m.id) return;
    a.latest = m;
    if (m.status === 'expired') return close();
    if (m.status === 'done') {
      if (a.resolving) return showPayment(a);
      a.resolving = true;
      reveal(a, m, verified);
      return;
    }
    if (a.resolving) return;
    // Move the existing controls rather than creating a second set of actions.
    const controls = card.querySelector('.dg-actions');
    if (!controls) return;
    a.slot = document.createComment('Round controls');
    a.controls = controls;
    controls.replaceWith(a.slot);
    a.dock.replaceChildren(controls);
    a.dialog.dataset.phase = m.status;
    a.status.textContent = m.status === 'reveal' ? 'Locked in' : m.ready?.[me()] ? 'Ready' :
      { flip: 'Flip the coin', dice: 'Roll 1–100', rps: 'Choose your move' }[m.game];
    if (m.game !== 'flip') a.players.forEach((p, i) => {
      p.lastChild.textContent = m.ready?.[a.seats[i]] ? 'Sealed' : m.game === 'dice' ? 'Waiting to roll' : 'Choosing';
    });
  }

  return { update, reset() { close(); dismissed = null; } };
}
