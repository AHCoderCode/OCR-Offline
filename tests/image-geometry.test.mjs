import test from 'node:test';
import assert from 'node:assert/strict';
import { estimateTextSkewDegrees, estimatePlateSurfaceGeometry } from '../src/anpr/image-geometry.js';

function makeSlantedLine(angleDegrees) {
  const width = 240;
  const height = 100;
  const rgba = new Uint8ClampedArray(width * height * 4);
  for (let offset = 0; offset < rgba.length; offset += 4) {
    rgba[offset] = 255;
    rgba[offset + 1] = 255;
    rgba[offset + 2] = 255;
    rgba[offset + 3] = 255;
  }

  const angle = angleDegrees * Math.PI / 180;
  for (let x = 18; x < width - 18; x += 1) {
    const centerY = Math.round(height / 2 + Math.tan(angle) * (x - width / 2));
    for (let y = centerY - 4; y <= centerY + 4; y += 1) {
      if (y < 0 || y >= height) continue;
      const offset = (y * width + x) * 4;
      rgba[offset] = 12;
      rgba[offset + 1] = 12;
      rgba[offset + 2] = 12;
    }
  }

  return { rgba, width, height };
}

test('estimates the direction and magnitude of a tilted text line', () => {
  const image = makeSlantedLine(-13);
  const angle = estimateTextSkewDegrees(image.rgba, image.width, image.height);
  assert.ok(Math.abs(angle - (-13)) < 2, 'expected about -13 degrees, received ' + angle);
});

test('does not deskew an already horizontal line', () => {
  const image = makeSlantedLine(0);
  assert.equal(estimateTextSkewDegrees(image.rgba, image.width, image.height), 0);
});

test('returns zero for an image without dark character strokes', () => {
  const width = 120;
  const height = 50;
  const rgba = new Uint8ClampedArray(width * height * 4);
  for (let offset = 0; offset < rgba.length; offset += 4) {
    rgba[offset] = 245;
    rgba[offset + 1] = 245;
    rgba[offset + 2] = 245;
    rgba[offset + 3] = 255;
  }
  assert.equal(estimateTextSkewDegrees(rgba, width, height), 0);
});

function makeRotatedPlate(angleDegrees) {
  const width = 320, height = 220;
  const rgba = new Uint8ClampedArray(width * height * 4);
  for (let o = 0; o < rgba.length; o += 4) {
    rgba[o]=44; rgba[o+1]=44; rgba[o+2]=44; rgba[o+3]=255;
  }
  const angle = angleDegrees*Math.PI/180;
  const ux=Math.cos(angle), uy=Math.sin(angle), vx=-uy, vy=ux;
  for (let y=0;y<height;y+=1) for (let x=0;x<width;x+=1) {
    const dx=x-width/2, dy=y-height/2;
    const u=dx*ux+dy*uy, v=dx*vx+dy*vy;
    if (Math.abs(u)<=125 && Math.abs(v)<=34) {
      const o=(y*width+x)*4;
      rgba[o]=246; rgba[o+1]=246; rgba[o+2]=242;
    }
  }
  return {rgba,width,height};
}
test('finds and aligns a full tilted white plate around a partial text detection', () => {
  const image=makeRotatedPlate(-28);
  const geometry=estimatePlateSurfaceGeometry(image.rgba,image.width,image.height,{x1:105,y1:80,x2:170,y2:135});
  assert.ok(geometry,'expected a plate surface to be found');
  assert.ok(Math.abs(geometry.angleDegrees-(-28))<2);
  assert.ok(geometry.width>200);
  assert.ok(geometry.aspectRatio>3);
  assert.ok(geometry.box.x2-geometry.box.x1>180);
});
test('finds a yellow plate surface separately from a dark background', () => {
  const width=320,height=220,rgba=new Uint8ClampedArray(width*height*4);
  for(let o=0;o<rgba.length;o+=4){rgba[o]=38;rgba[o+1]=38;rgba[o+2]=38;rgba[o+3]=255;}
  for(let y=65;y<145;y+=1)for(let x=35;x<285;x+=1){
    const o=(y*width+x)*4;rgba[o]=250;rgba[o+1]=174;rgba[o+2]=18;
  }
  const geometry=estimatePlateSurfaceGeometry(rgba,width,height,{x1:100,y1:80,x2:210,y2:130});
  assert.ok(geometry,'expected yellow plate surface');
  assert.equal(geometry.mode,'yellow');
  assert.ok(geometry.aspectRatio>2.5);
});
test('does not invent a plate surface without plate-colored pixels', () => {
  const width=120,height=80,rgba=new Uint8ClampedArray(width*height*4);
  for(let o=0;o<rgba.length;o+=4){rgba[o]=38;rgba[o+1]=38;rgba[o+2]=38;rgba[o+3]=255;}
  assert.equal(estimatePlateSurfaceGeometry(rgba,width,height,{x1:30,y1:20,x2:80,y2:55}),null);
});

function makePlateWithSplitSurface(angleDegrees) {
  const image = makeRotatedPlate(angleDegrees);
  const { rgba, width, height } = image;
  const angle = angleDegrees * Math.PI / 180;
  const ux = Math.cos(angle), uy = Math.sin(angle);
  const vx = -uy, vy = ux;
  const centerX = width / 2, centerY = height / 2;

  for (let y = 0; y < height; y += 1) {
    for (let x = 0; x < width; x += 1) {
      const dx = x - centerX, dy = y - centerY;
      const u = dx * ux + dy * uy;
      const v = dx * vx + dy * vy;
      if (Math.abs(u) < 7 && Math.abs(v) < 37) {
        const offset = (y * width + x) * 4;
        rgba[offset] = 35;
        rgba[offset + 1] = 35;
        rgba[offset + 2] = 35;
      }
    }
  }
  return image;
}

test('recovers the complete plate when the detector sees only its left-hand characters', () => {
  const image = makePlateWithSplitSurface(-28);
  const angle = -28 * Math.PI / 180;
  const ux = Math.cos(angle), uy = Math.sin(angle);
  const vx = -uy, vy = ux;
  const point = (u, v) => ({
    x: image.width / 2 + u * ux + v * vx,
    y: image.height / 2 + u * uy + v * vy
  });
  const corners = [point(-112,-18),point(-38,-18),point(-38,18),point(-112,18)];
  const detectionBox = {
    x1: Math.floor(Math.min(...corners.map(p=>p.x))),
    y1: Math.floor(Math.min(...corners.map(p=>p.y))),
    x2: Math.ceil(Math.max(...corners.map(p=>p.x))),
    y2: Math.ceil(Math.max(...corners.map(p=>p.y)))
  };

  const geometry = estimatePlateSurfaceGeometry(
    image.rgba, image.width, image.height, detectionBox
  );

  assert.ok(geometry, 'expected the larger plate surface to be recovered');
  assert.ok(Math.abs(geometry.angleDegrees - (-28)) < 3);
  assert.ok(geometry.width > 200, 'the recovered crop must include the missing right-hand characters');
  assert.ok(geometry.box.x2 - geometry.box.x1 > 180);
});

test('does not stretch a neighboring bright background into a plate when detector support is weak', () => {
  const width = 280, height = 180;
  const rgba = new Uint8ClampedArray(width * height * 4);
  for (let o=0;o<rgba.length;o+=4) {
    rgba[o]=170; rgba[o+1]=170; rgba[o+2]=170; rgba[o+3]=255;
  }
  const geometry = estimatePlateSurfaceGeometry(
    rgba, width, height, {x1:130,y1:80,x2:170,y2:105}
  );
  assert.equal(geometry, null);
});

test('classifies a white and yellow plate from the detected plate area, not nearby regions', () => {
  const width=360,height=220,rgba=new Uint8ClampedArray(width*height*4);
  for(let o=0;o<rgba.length;o+=4){rgba[o]=55;rgba[o+1]=55;rgba[o+2]=55;rgba[o+3]=255;}
  for(let y=25;y<100;y+=1)for(let x=30;x<330;x+=1){
    const o=(y*width+x)*4;rgba[o]=242;rgba[o+1]=239;rgba[o+2]=232;
  }
  for(let y=120;y<195;y+=1)for(let x=30;x<330;x+=1){
    const o=(y*width+x)*4;rgba[o]=250;rgba[o+1]=154;rgba[o+2]=1;
  }
  const white=estimatePlateSurfaceGeometry(rgba,width,height,{x1:60,y1:35,x2:300,y2:90});
  const yellow=estimatePlateSurfaceGeometry(rgba,width,height,{x1:60,y1:130,x2:300,y2:185});
  assert.ok(white);
  assert.ok(yellow);
  assert.equal(white.mode,'white');
  assert.equal(yellow.mode,'yellow');
});
