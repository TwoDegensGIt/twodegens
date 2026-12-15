import * as T from './vendor/three.js';

const pi = Math.PI;
const tau = 2 * pi;
const clamp = n => Math.max(0, Math.min(1, n));
const ease = t => t * t * (3 - 2 * t);
const metal = (color, metalness = .65, roughness = .26) =>
  new T.MeshStandardMaterial({ color, metalness, roughness });

function mesh(parent, geometry, material, x = 0, y = 0, z = 0) {
  const part = new T.Mesh(geometry, material);
  part.position.set(x, y, z);
  parent.add(part);
  return part;
}

function texture(w, h, draw) {
  const canvas = document.createElement('canvas');
  canvas.width = w;
  canvas.height = h;
  draw(canvas.getContext('2d'), w, h);
  const result = new T.CanvasTexture(canvas);
  result.colorSpace = T.SRGBColorSpace;
  return result;
}

// Wide softboxes plus narrow strip lights give moving highlights to bevels.
function studio() {
  const map = texture(512, 256, (ctx, w, h) => {
    ctx.fillStyle = '#262443';
    ctx.fillRect(0, 0, w, h);
    for (const [x, y, width, height, color] of [
      [0, 12, 512, 48, '#eceaff'], [85, 65, 82, 93, '#fff8df'],
      [174, 65, 8, 110, '#ffffff'], [270, 108, 62, 24, '#9781ff'],
      [355, 68, 24, 118, '#ffffff'], [416, 98, 65, 45, '#83ffec'],
      [0, 198, 512, 20, '#a09adc'],
    ]) {
      ctx.fillStyle = color;
      ctx.fillRect(x, y, width, height);
    }
  });
  map.mapping = T.EquirectangularReflectionMapping;
  return map;
}

function relief(parent, points, material, depth = .055, bevel = .018) {
  const shape = new T.Shape();
  points.forEach(([x, y], i) => i ? shape.lineTo(x, y) : shape.moveTo(x, y));
  shape.closePath();
  return mesh(parent, new T.ExtrudeGeometry(shape, {
    depth, bevelThickness: bevel, bevelSize: bevel, bevelSegments: 3,
  }), material);
}

// One draw call per ring, even for the knurled edge.
function ring(parent, geometry, material, count, radius, z) {
  const band = new T.InstancedMesh(geometry, material, count);
  const part = new T.Object3D();
  for (let i = 0; i < count; i++) {
    const angle = tau * i / count;
    part.position.set(Math.sin(angle) * radius, Math.cos(angle) * radius, z);
    part.rotation.z = -angle;
    part.updateMatrix();
    band.setMatrixAt(i, part.matrix);
  }
  parent.add(band);
}

function coin() {
  const group = new T.Group();
  const gold = metal(0xffb72e, .84, .22);
  const light = metal(0xffe28c, .78, .18);
  mesh(group, new T.CylinderGeometry(1.18, 1.18, .19, 96), gold).rotation.x = pi / 2;
  ring(group, new T.BoxGeometry(.032, .036, .16), light, 100, 1.178, 0);
  for (const side of [1, -1]) {
    const face = new T.Group();
    group.add(face);
    face.rotation.x = side === 1 ? 0 : pi;
    face.position.z = side * .1;
    mesh(face, new T.CircleGeometry(.95, 96), metal(side === 1 ? 0x241d42 : 0x513566, .45, .28));
    mesh(face, new T.TorusGeometry(1.139, .042, 12, 96), light);
    mesh(face, new T.TorusGeometry(.954, .027, 10, 96), light);
    ring(face, new T.BoxGeometry(.021, .084, .015), light, 60, 1.045, .01);
    if (side === 1) {
      [0x35ffbd, 0x45caff, 0xb979ff].forEach((color, index) => {
        const bar = relief(face, [[-.64, -.105], [.44, -.105], [.64, .105], [-.44, .105]], metal(color, .24, .21));
        bar.position.y = (1 - index) * .35;
        if (index === 1) bar.rotation.x = pi;
        bar.position.z = index === 1 ? .075 : .01;
      });
    } else {
      relief(face, [[-.52,.52],[.52,.52],[.52,.25],[.16,.25],[.16,-.56],[-.16,-.56],[-.16,.25],[-.52,.25]], light);
    }
  }
  return group;
}

function die(index) {
  const group = new T.Group();
  const body = metal(index ? 0xac83ff : 0x42edbc, .26, .22);
  mesh(group, new T.RoundedBoxGeometry(1.45, 1.45, 1.45, 5, .2), body);
  const faces = [[0,0],[0,pi/2],[0,pi],[0,-pi/2],[pi/2,0],[-pi/2,0]];
  const pip = new T.CircleGeometry(.084, 24);
  const ink = metal(0x0c0a21, .05, .5);
  faces.forEach(([x,y], i) => {
    const side = new T.Group();
    group.add(side);
    side.rotation.set(x,y,0);
    if (!i) {
      const map = texture(256, 256, () => {});
      const panel = mesh(side, new T.PlaneGeometry(1.13,1.13), new T.MeshBasicMaterial({ map, transparent: true }), 0,0,.728);
      group.userData.label = value => {
        const ctx = map.image.getContext('2d');
        ctx.clearRect(0,0,256,256);
        ctx.fillStyle = '#11102c';
        ctx.font = (value === 100 ? 113 : 155) + 'px "Archivo Black", sans-serif';
        ctx.textAlign = 'center';
        ctx.textBaseline = 'middle';
        ctx.fillText(String(value),128,138,245);
        map.needsUpdate = true;
      };
      group.userData.label('?');
      panel.renderOrder = 1;
    } else {
      const pips = [[-1,-1],[1,1]];
      if (i >= 3) pips.push([-1,1],[1,-1]);
      if (i % 2 === 0) pips.push([0,0]);
      if (i === 5) pips.push([-1,0],[1,0]);
      for (const [px,py] of pips) {
        mesh(side,pip,ink,px*.34,py*.34,.728);
      }
    }
  });
  return group;
}

export function createStage(host, game, reduced) {
  const canvas = document.createElement('canvas');
  const context = canvas.getContext('webgl2', { alpha: true, antialias: true });
  if (!context) return null;
  const renderer = new T.WebGLRenderer({ canvas, context, alpha:true, antialias:true });
  renderer.setPixelRatio(Math.min(devicePixelRatio, 2));
  const scene = new T.Scene();
  const camera = new T.PerspectiveCamera(32, 1, .1, 40);
  camera.position.z = 9;
  scene.environment = studio();
  scene.add(new T.HemisphereLight(0xfff5eb,0x7066b5,1.4));
  const key = new T.DirectionalLight(0xfff5dd,2.1);
  key.position.set(-4,5,6);
  scene.add(key);
  const rim = new T.DirectionalLight(0xa697ff, 3.4);
  rim.position.set(4,2,-4);
  scene.add(rim);
  const shadow = texture(128,128,ctx=>{
    const gradient=ctx.createRadialGradient(64,64,0,64,64,63);
    gradient.addColorStop(0,'#05021aee');
    gradient.addColorStop(1,'#05021a00');
    ctx.fillStyle=gradient;
    ctx.fillRect(0,0,128,128);
  });
  const pieces = (game === 'flip' ? [0] : [0,1]).map(i=>{
    const model = game === 'flip' ? coin() : die(i);
    const node = new T.Group();
    node.add(model);
    scene.add(node);
    const shade = mesh(scene,new T.PlaneGeometry(3.1,.5),new T.MeshBasicMaterial({map:shadow,transparent:true,depthWrite:false}));
    return {node,model,shade};
  });
  host.append(canvas);
  let start = null, result, seats, frame, stopped = false;
  const entered = performance.now();
  function draw(now) {
    const idle = start === null;
    const t = idle ? 0 : reduced.matches ? 1 : clamp((now-start)/2100);
    const time = reduced.matches ? 0 : (now-entered)/1000;
    const spin = ease(clamp(t/.8));
    const rebound = clamp((t-.76)/.24);
    const bounce = t < .76 ? 4*(t/.76)*(1-t/.76) : .16*Math.sin(pi*rebound);
    const settle = .16 * Math.sin(3*pi*rebound) * (1-rebound);
    const float = idle ? Math.sin(time*2.4) : 0;
    // Push in as the outcome lands, leaving headroom for the airborne pieces.
    camera.position.z = 9 - .42*Math.sin(t*pi) - .72*ease(clamp((t-.72)/.28));
    pieces.forEach(({node,model,shade},i)=>{
      const dir = i ? -1 : 1;
      const two = game !== 'flip';
      const baseX = two ? -dir * 1.17 : 0;
      const x = baseX - dir * .31*Math.sin(t*pi);
      const y = -.42 + (idle ? float*.095 : bounce*1.27);
      node.position.set(x,y,0);
      shade.position.set(x,-1.61,-.15);
      shade.material.opacity = .89 - bounce*.64;
      if (game === 'flip') {
        const end = result?.face === 'tails' ? 9*pi : 8*pi;
        node.rotation.set(.13 + spin*end + settle, .3 + .55*Math.sin(t*tau) + float*.22, -.12 + .18*Math.sin(t*pi));
      } else if (game === 'dice') {
        node.rotation.set(.29 + spin*3*tau + settle, -dir*(.41+spin*2*tau),dir*(.08+float*.08+spin*tau+settle));
        if (t>.65 && !node.userData.landed) {
          model.userData.label(result.rolls[seats[i]]);
          node.userData.landed=true;
        }
      }
    });
    renderer.render(scene,camera);
    if (!stopped && !reduced.matches && (idle || t<1)) frame=requestAnimationFrame(draw);
  }
  function resize() {
    if (!canvas.clientWidth || !canvas.clientHeight) return;
    renderer.setSize(canvas.clientWidth,canvas.clientHeight,false);
    camera.aspect=canvas.clientWidth/canvas.clientHeight;
    camera.fov=32/Math.min(1,camera.aspect);
    camera.updateProjectionMatrix();
    cancelAnimationFrame(frame);
    draw(performance.now());
  }
  const observer=new ResizeObserver(resize);
  observer.observe(canvas);
  resize();
  return {
    play(r, order) {
      seats=order;
      result=r;
      start=performance.now();
      cancelAnimationFrame(frame);
      draw(start);
    },
    dispose() {
      stopped=true;
      cancelAnimationFrame(frame);
      observer.disconnect();
      const resources=new Set([scene.environment]);
      scene.traverse(obj=>{
        if(obj.isInstancedMesh) obj.dispose();
        if(obj.isMesh){
          resources.add(obj.geometry);
          resources.add(obj.material);
          if(obj.material.map) resources.add(obj.material.map);
        }
      });
      resources.forEach(item=>item.dispose());
      renderer.dispose();
      renderer.forceContextLoss();
      canvas.remove();
    }
  };
}
