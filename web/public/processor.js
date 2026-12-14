// The flow drawing is rendered into the static HTML so it also works without JS.
const lid = 'M-139 -10 -19 -71 Q0 -81 19 -71 L139 -10 Q159 0 139 10 L19 71 Q0 81 -19 71 L-139 10 Q-159 0 -139 -10Z';
const wall = 'M-149 0 Q-149 5 -139 10 L-19 71 Q0 81 19 71 L139 10 Q149 5 149 0 V25 Q149 30 139 35 L19 96 Q0 106 -19 96 L-139 35 Q-149 30 -149 25Z';
const lip = 'M-149 0 Q-149 5 -139 10 L-19 71 Q0 81 19 71 L139 10 Q149 5 149 0';
const repeat = (count, render) => Array.from({length: count}, (_, i) => render(i)).join('');

function layer(y, top) {
  return `<g transform="translate(365 ${y})">
    <path d="${wall}" fill="url(#side)" stroke="#b5a0ff" stroke-opacity=".55"/>
    <path d="${lip}" transform="translate(0 24)" stroke="#aa85ff" stroke-width="3" filter="url(#bloom)" fill="none"/>
    <path d="${lip}" transform="translate(0 24)" stroke="#cab6ff" stroke-width="1.5" fill="none"/>
    <g transform="matrix(1 .508 0 1 -121 26)">
      ${repeat(5, i => `<rect x="${i*10}" width="5" height="5" rx="1.8" fill="${i<3?'#efeaff':'#9473e6'}"/>`)}
    </g>
    <g transform="matrix(1 -.508 0 1 63 55)">
      ${repeat(18, i => `<path d="M${4*i} 0v10" stroke="#060420" stroke-width="2"/>`)}
    </g>
    <path d="${lid}" fill="url(#${top?'cover':'glass'})" stroke="#c7baff" stroke-width="1.7"/>
    <path d="${lid}" transform="scale(.94)" fill="none" stroke="#d8cfff" stroke-opacity=".44"/>
    ${top ? `<g transform="scale(.97 .97)" fill="#fff">
      <path d="M-54 -14 0 -41 54 -14 0 13Z"/>
      <path d="M-54 0 -40 -7 0 13 40 -7 54 0 0 27Z" transform="translate(0 5)" opacity=".88"/>
      <path d="M-54 0 -40 -7 0 13 40 -7 54 0 0 27Z" transform="translate(0 23)" opacity=".69"/>
    </g>` : `<path d="${lid}" transform="translate(0 -14) scale(.93)" fill="#ab85ff" filter="url(#haze)"/>`}
  </g>`;
}

const lanes = [
  ['M-5 91 96 142 Q106 147 116 142 L136 132 Q146 127 156 132 L316 212', '#b198ff'],
  ['M-5 180 126 245 Q136 250 146 245 L186 225 Q196 220 206 225 L304 274', '#7cb6ff'],
  ['M-5 370 170 282 Q180 277 190 282 L233 304 Q243 309 253 304 L310 275', '#6be5de'],
  ['M54 470 300 347', '#e9a6ff'],
  ['M416 225 626 120 Q636 115 646 120 L664 129 Q674 134 684 129 L756 93', '#b797ff'],
  ['M455 263 539 221 Q549 216 559 221 L594 239 Q604 244 614 239 L764 164', '#76cbff'],
  ['M412 280 516 332 Q526 337 536 332 L570 315 Q580 310 590 315 L759 400', '#bc94ff'],
  ['M399 309 688 454', '#9078ff'],
];

function lane([path, color], i) {
  return `<g color="${color}">
    <path id="lane-${i}" d="${path}" stroke="currentColor" stroke-width="1.4" fill="none" opacity=".66"/>
    <path d="${path}" stroke="currentColor" stroke-width="5" filter="url(#bloom)" opacity=".42" fill="none"/>
    ${repeat(3, j => `<g>
      <animateMotion dur="5.6s" begin="-${((i*1.07+j*1.867)%5.6).toFixed(2)}s" repeatCount="indefinite"><mpath href="#lane-${i}"/></animateMotion>
      <ellipse rx="16" ry="8" fill="currentColor" filter="url(#bloom)" opacity=".6"/>
      <path d="M-8 -5 0 -9 8 -5 8 3 0 7 -8 3Z" fill="currentColor" stroke="currentColor"/>
      <path d="M0 -1 8 -5V3L0 7Z" fill="#170856" opacity=".44"/>
      <path d="M-8 -5 0 -9 8 -5 0 -1Z" fill="white" opacity=".7"/>
    </g>`)}
  </g>`;
}

export function diagram() {
  return `<figure class="diagram">
    <svg class="processor" viewBox="0 0 730 500" role="img" aria-label="Jobs from four tenant queues pass through the FairSlot scheduler to shared workers">
      <defs>
        <linearGradient id="side">
          <stop stop-color="#5735be"/><stop offset=".045" stop-color="#281267"/><stop offset=".43" stop-color="#120d2f"/>
          <stop offset=".495" stop-color="#452995"/><stop offset=".565" stop-color="#281761"/>
          <stop offset=".925" stop-color="#1d1253"/><stop offset="1" stop-color="#724fea"/>
        </linearGradient>
        <linearGradient id="cover" x1="0" y1=".2" x2=".85" y2="1">
          <stop stop-color="#bfaaff"/><stop offset=".32" stop-color="#9671ff"/>
          <stop offset=".63" stop-color="#7450ed"/><stop offset="1" stop-color="#392489"/>
        </linearGradient>
        <linearGradient id="glass" x2=".4" y2="1"><stop stop-color="#1e1142"/><stop offset="1" stop-color="#6941eb"/></linearGradient>
        <radialGradient id="aura"><stop stop-color="#8354ff" stop-opacity=".54"/><stop offset="1" stop-color="#5321db" stop-opacity="0"/></radialGradient>
        <radialGradient id="falloff"><stop offset=".56" stop-color="white"/><stop offset="1"/></radialGradient>
        <mask id="fade"><rect width="730" height="500" fill="url(#falloff)"/></mask>
        <filter id="bloom" x="-100%" y="-150%" width="300%" height="400%"><feGaussianBlur stdDeviation="4"/></filter>
        <filter id="haze" x="-50%" y="-60%" width="200%" height="220%"><feGaussianBlur stdDeviation="12"/></filter>
        <pattern id="grid" width="72" height="36" patternUnits="userSpaceOnUse">
          <path d="M0 0 72 36 M0 36 72 0" stroke="#7863cb" stroke-opacity=".25" stroke-width=".8"/>
          <circle cx="36" cy="18" r="1.5" fill="#9981ff" opacity=".5"/>
        </pattern>
      </defs>
      <g mask="url(#fade)">
        <rect width="730" height="500" fill="url(#grid)"/>
        <ellipse cx="365" cy="250" rx="340" ry="237" fill="url(#aura)"/>
        ${repeat(2,i=>`<g transform="translate(${i*730} 0) scale(${1-i*2} 1)" fill="none" stroke="#9583ea" opacity=".5">
          ${repeat(4,n=>`<path transform="translate(0 ${n*10})" d="M-10 135 127 203 Q137 208 147 203 L172 191 Q182 186 192 191 L254 222 M116 458 265 384 Q275 379 285 384 L313 398 Q323 403 333 398 L366 382"/>`)}
          ${repeat(3,n=>`<path transform="translate(${n*22} 0)" d="M84 0 227 72 Q237 77 227 82 L182 105 Q172 110 182 115 L284 166"/>`)}
        </g>`)}
        <path transform="translate(365 296) scale(1.26)" d="${lid}" fill="#5023bc" fill-opacity=".23" stroke="#8966ff"/>
        ${lanes.map(lane).join('')}
      </g>
      <ellipse cx="365" cy="312" rx="175" ry="96" fill="url(#aura)"/>
      ${layer(268,false)}${layer(210,false)}${layer(152,true)}
    </svg>
    <button class="motion" aria-label="Pause diagram" type="button">Ⅱ</button>
  </figure>`;
}
