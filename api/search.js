/* =============================================================================
   GET /api/search?q={query}&limit=10
   ----------------------------------------------------------------------------
   Búsqueda inteligente con ranking de "más vendidos" sobre catálogo Tiendanube.

   Flujo:
   1) Lee cache de productos en Vercel KV (key "tn_products_v1", TTL 1h)
   2) Si no hay cache → trae TODOS los productos paginados desde TN API
      (per_page=200, loop hasta página vacía) y los normaliza/indexa
   3) Filtra solo published === true y stock > 0
   4) Detecta si la query matchea un type-alias (creatina, proteina, etc.)
   5) Ranking:
        - Con typeHit  → dentro del tipo: match de NOMBRE primero (prefijo de
                         palabra > contiene > solo-categoria), luego ventas
        - Sin typeHit  → tier-based (starts-with name → brand → contains)
                         con ventas como tiebreaker
   6) Devuelve { matches, total, typeHit, cached }

   PROXY de ventas (importante):
   - Hoy: srVendidos = hash determinístico (brand+name) → 50..1549
   - Mañana (upgrade real-data):
     • Cron diario lee /v1/{store}/orders últimos 30 días
     • Cuenta apariciones por product_id
     • Guarda score en KV: hset("tn_sales_v1", product_id, count)
     • Reemplazar srVendidos(p) por: (await kv.hget('tn_sales_v1', p.id)) ?? 0
     • Mantener fallback al hash si KV vacío (cold start)

   Errores:
   - 400 falta query
   - 500 Tiendanube falla / KV falla
============================================================================= */

import { kv } from '@vercel/kv';
import { waitUntil, getCache } from '@vercel/functions';
import { tnApiFetch } from './_lib/tiendanube-salida.js';

// Vercel: subir el timeout máximo de la función (Pro lo respeta; en Hobby no daña)
export const maxDuration = 60;

// ============== CONFIG ==============
const {
  TIENDANUBE_STORE_ID,
  TIENDANUBE_ACCESS_TOKEN,
  TIENDANUBE_USER_AGENT,
} = process.env;

const TN_BASE = `https://api.tiendanube.com/v1/${TIENDANUBE_STORE_ID}`;
const TN_HEADERS = {
  'Authentication': `bearer ${TIENDANUBE_ACCESS_TOKEN}`,
  'User-Agent': TIENDANUBE_USER_AGENT || 'Morashop',
  'Content-Type': 'application/json',
};

const KV_CACHE_KEY = 'tn_products_v2';   // v2: price ahora usa promotional_price + compareAt
// El indice se considera FRESCO 1 hora (stock y precios). Pasada la hora se sigue
// sirviendo al instante y se reconstruye en segundo plano; se guarda 2 dias para que
// siempre haya uno para servir. Antes vencia a la hora y el primer buscador de cada
// hora esperaba la reconstruccion completa dentro de su pedido: 27,6 s medidos el
// 23/09/2026, mas que los 8 s que espera la lupa, que se le quedaba vacia.
const KV_TTL_SECONDS = 3600;              // fresco
const KV_KEEP_SECONDS = 2 * 24 * 3600;    // se conserva para servir mientras se refresca
const KV_BUILT_AT_KEY = 'tn_products_v2_at';
const KV_LOCK_KEY = 'tn_products_v2_lock';

// ============== HELPERS ==============

// Normaliza: lowercase + sin tildes + trim + colapsa espacios
function srNorm(s) {
  return String(s || '')
    .toLowerCase()
    .normalize('NFD').replace(/[̀-ͯ]/g, '')
    .replace(/\s+/g, ' ')
    .trim();
}

// Las formas de escribir USB-C en nombres y búsquedas (ver SR_ANTES). Sin /g: hydrateItem la usa con .test().
const SR_TIPO_C_RE = / (?:usb[- ]?(?:tipo[- ]?)?c|usb[- ]?typec|tipo[- ]?c|type[- ]?c|typec|tipoc|usbc)(?![a-z0-9])/;

// Hash determinístico estilo Java String.hashCode — misma fórmula que el prototipo
function srSeed(p) {
  const s = ((p.brand || '') + (p.name || '')).toLowerCase();
  let h = 0;
  for (let i = 0; i < s.length; i++) {
    h = ((h << 5) - h) + s.charCodeAt(i);
    h = h & h; // forzar 32-bit
  }
  return Math.abs(h);
}

// Proxy de ventas: 50..1549 (determinístico por brand+name)
function srVendidos(p) {
  return (srSeed(p) % 1500) + 50;
}

// Aliases de types → palabras que tipea el usuario (sub-cats reales del catálogo)
// Regla: aca NO van productos ni marcas que la tienda no vende. Un alias hace dos cosas: manda
// la busqueda al rubro entero y, por substring, le pone ese rubro a todo producto que lo tenga
// en el nombre. Con 'melatonina' quien la buscaba veia omega 3 y magnesio; con 'alfajor',
// pancakes y barras; y 'c4' convertia en pre-entreno a la cortadora de pelo "Bc4" (13/10/2026).
// Lo mismo con 'tostadora' (no hay tostadoras: salia toda la cocina electrica) y 'ghee' (salia un
// edulcorante) (15/10/2026).
const SR_TYPE_ALIASES = {
  // Suplementos
  'proteinas':         ['proteina', 'proteinas', 'protein', 'whey', 'caseina', 'isolate', 'aislada'],
  'creatinas':         ['creatina', 'crea', 'creatinas', 'monohidrato', 'creatine'],
  'vitaminas-salud':   ['vitamina', 'vitaminas', 'multivitaminico', 'colageno', 'magnesio', 'omega', 'zinc', 'biotina', 'salud'],
  'bcaa-aminos':       ['bcaa', 'aminoacido', 'aminoacidos', 'amino', 'glutamina', 'arginina', 'leucina'],
  'pre-entrenos':      ['pre-entreno', 'pre-entrenos', 'preentreno', 'pre workout', 'preworkout', 'pump'],
  'quemadores':        ['quemador', 'quemadores', 'fat burner', 'termogenico', 'lipo', 'cla', 'adelgazante', 'detox'],
  // 'combos' salió el 4/11/2026: el dueño no vende combos (están ocultos) y "combo" mostraba de relleno un kit
  // de Play Doh, un pack de sidra y dardos Nerf.
  'snacks-proteicos':  ['barra', 'barras', 'gel', 'geles', 'snack', 'cookies', 'pancake', 'gomitas'],
  'cafeina-energia':   ['cafeina', 'caffeine', 'cafeine', 'energia'],
  'carbo-isotonicos':  ['isotonico', 'isotonicos', 'carbo', 'carbohidrato', 'electrolitos', 'hidratacion'],
  'ganadores':         ['ganador', 'ganadores', 'mass gainer', 'gainer', 'serious mass', 'mutant mass'],
  // Supermercado
  'aceites-vinagres':  ['aceite', 'aceites', 'vinagre', 'aceto', 'oliva'],
  'panales-absorbentes':['panal', 'panales', 'toallita', 'toallitas', 'apositos', 'incontinencia', 'higiene'],
  'salsas-jarabes':    ['salsa', 'salsas', 'jarabe', 'syrup'],
  'pasta-mani':        ['pasta mani', 'pasta de mani', 'mantequilla mani', 'manteca de mani'],
  'almacen-fit':       ['almacen', 'fit'],
  'miel-endulzantes':  ['miel', 'endulzante', 'edulcorante'],
  'yerba-mate':        ['yerba', 'mate'],
  // Electro. 19/10/2026, llegó la línea Kanji / Westinghouse / Harrison: vuelve 'tostadora' (ahora hay), se
  // sumaron TV y audio y jardín y exterior, y salieron dos alias que metían cosas de otro rubro: 'aire' ponía la
  // "Pochoclera ... de Aire Caliente" entre las heladeras y 'robot' un juguete entre las aspiradoras. 'air fryer'
  // tampoco va: ningún nombre lo dice (dicen "Freidora de Aire"); lo resuelve SR_ANTES.
  'cocina-electrica':  ['cafetera', 'pava', 'licuadora', 'batidora', 'freidora', 'horno', 'yogurtera', 'sandwicher', 'tostadora'],
  'bano-espejos':      ['inodoro', 'bacha', 'griferia', 'espejo', 'baño'],
  'salud-medicion':    ['balanza', 'termometro', 'oximetro', 'tensiometro', 'nebulizador'],
  'cuidado-personal':  ['plancha', 'secador', 'planchita', 'depiladora'],
  'grandes-electro':   ['lavarropas', 'heladera', 'freezer', 'frigobar', 'secarropas'],
  'limpieza':          ['aspirador', 'aspiradora'],
  'herramientas':      ['taladro', 'sierra', 'amoladora', 'atornillador', 'motosierra'],
  'climatizacion':     ['ventilador', 'calefactor', 'estufa', 'caloventor'],
  'tv-audio':          ['televisor', 'parlante', 'proyector'],
  'exterior':          ['reposera', 'sombrilla', 'mesa plegable', 'silla plegable'],
  // Bodega
  'vinos-tintos':      ['vino', 'vinos', 'tinto', 'tintos', 'malbec', 'cabernet', 'merlot', 'syrah'],
  'vinos-blancos':     ['blanco', 'blancos', 'chardonnay', 'sauvignon', 'torrontes'],
  'destilados':        ['gin', 'whisky', 'vodka', 'ron', 'aperitivo', 'vermut', 'fernet'],
  'espumantes':        ['espumante', 'champagne', 'brut', 'champa'],
  // Bananero
  'bananero':          ['japi', 'picante', 'salsa picante', 'cerveza japi', 'merch']
};

// Labels legibles por type (para devolver al cliente en typeHit.label)
const SR_TYPE_LABEL = {
  'proteinas':          'Proteínas',
  'creatinas':          'Creatinas',
  'vitaminas-salud':    'Vitaminas y Salud',
  'bcaa-aminos':        'BCAA y Aminoácidos',
  'pre-entrenos':       'Pre-entrenos',
  'quemadores':         'Quemadores',
  'combos':             'Combos',
  'snacks-proteicos':   'Snacks Proteicos',
  'cafeina-energia':    'Cafeína y Energía',
  'carbo-isotonicos':   'Carbo e Isotónicos',
  'ganadores':          'Ganadores de masa',
  'aceites-vinagres':   'Aceites y Vinagres',
  'panales-absorbentes':'Pañales y Absorbentes',
  'salsas-jarabes':     'Salsas y Jarabes',
  'pasta-mani':         'Pasta de Maní',
  'almacen-fit':        'Almacén Fit',
  'miel-endulzantes':   'Miel y Endulzantes',
  'yerba-mate':         'Yerba Mate',
  'cocina-electrica':   'Cocina Eléctrica',
  'bano-espejos':       'Baño y Espejos',
  'salud-medicion':     'Salud y Medición',
  'cuidado-personal':   'Cuidado Personal',
  'grandes-electro':    'Grandes Electrodomésticos',
  'limpieza':           'Limpieza',
  'herramientas':       'Herramientas',
  'climatizacion':      'Climatización',
  'tv-audio':           'TV y Audio',
  'exterior':           'Jardín y Exterior',
  'vinos-tintos':       'Vinos Tintos',
  'vinos-blancos':      'Vinos Blancos',
  'destilados':         'Destilados',
  'espumantes':         'Espumantes',
  'bananero':           'Bananero',
  'lacteos':            'Lácteos',
  'leches-infantiles':  'Leches infantiles',
  'cafe':               'Café',
  'mascotas':           'Mascotas',
};

// ============== LACTEOS Y LECHES INFANTILES ==============
// Estos dos rubros NO van en SR_TYPE_ALIASES: esa tabla se aplica por substring al
// nombre de cada producto y "leche" aparece en salsas y wheys "Dulce de Leche", en un
// shake "Sabor Cafe Con Leche" y en "Sacaleche"; "bebe" en "bebedero". Aca el rubro
// sale de reglas sobre el NOMBRE, y la query cae en el rubro por palabras completas.
function srTipoPorNombre(nameKey) {
  const n = String(nameKey || '');
  if (/\b(nutrilon|profutura)\b|\bformula (de )?(inicio|continuacion|infantil)\b|\bleches? de formula\b/.test(n)) return 'leches-infantiles';
  // Solo si el producto ES leche (el nombre arranca con "Leche"/"Chocolatada") o es de La
  // Serenisima: un whey "Sabor Leche Condensada" sigue siendo proteina.
  if (/^(leches?|chocolatadas?)\b/.test(n) || /\bla serenisima\b/.test(n)) return 'lacteos';
  // Café (11/12/2026, llegaron Nescafé Gold, Dolce Gusto y Starbucks). Por alias no se puede: "cafe" está adentro de
  // "cafeina" y de "cafetera", y aparece en barras "sabor café" y en un rompecabezas "Café en París".
  if (!/\bcafeteras?\b/.test(n) && (/\b(nescafe|dolce gusto|starbucks)\b/.test(n) || /^(cafe|capsulas? (de )?cafe)\b/.test(n))) return 'cafe';
  // Mascotas (18/12/2026, llegaron camas, pretales y bebederos Ditron). Por alias no: "gato" está en unos auriculares
  // "Orejas De Gato", y "perro" en el vino Perro Callejero y en un peluche.
  if (/\b(mascotas?|perros?|pretal|cuchas?|bebederos?|bebedor|comederos?|rascador)\b/.test(n) && !/^vino\b|\b(plush|peluches?)\b/.test(n)) return 'mascotas';
  // "Apósito ... Con Gel" caía en geles por el alias 'gel' (antes, en quemadores por 'cla' de "Clásico").
  if (/^apositos?\b/.test(n)) return 'panales-absorbentes';
  // Aparatos Ditron con "gel" o "snacks" en el nombre: si no, salían buscando "gelatina" o "barra integra".
  if (/^cabina\b.*\bunas\b/.test(n)) return 'cuidado-personal';
  if (/^maquina para hacer (gofres|waffles)\b/.test(n)) return 'cocina-electrica';
  if (/^dispenser\b.*\bjabon\b/.test(n)) return 'bano-espejos';
  return null;
}

// Palabras que, SOLAS, describen el rubro entero ("leche", "leche para bebe",
// "nutrilon 1"): con esas se muestran todos los productos del rubro. Si la query trae
// algo mas especifico ("chocolatada", "leche en polvo") se busca por las palabras.
const SR_GENERICAS = {
  'lacteos': ['leche', 'leches', 'lacteo', 'lacteos', 'la', 'de', 'en', 'el', 'los'],
  'leches-infantiles': ['leche', 'leches', 'infantil', 'infantiles', 'formula', 'formulas', 'bebe', 'bebes', 'de', 'para',
    'en', 'polvo', 'maternizada', 'maternizadas', 'lactante', 'lactantes', 'nutrilon', 'profutura', 'nutricia', 'bago',
    'etapa', 'fase', 'inicio', 'continuacion', 'a', 'meses', 'anos', 'ano', '0', '1', '2', '3', '4', '6', '12', '24'],
  'cafe': ['cafe', 'cafes', 'nestle', 'el', 'la', 'de', 'en', 'para'],
  'mascotas': ['mascota', 'mascotas', 'perro', 'perros', 'perrito', 'perritos', 'gato', 'gatos', 'gatito', 'gatitos', 'cachorro',
    'cachorros', 'para', 'de', 'mi', 'el', 'la', 'los', 'las', 'y', 'accesorios', 'articulos', 'cosas'],
};
// Rubros que con la query generica devuelven SOLO el rubro. El buscador de la tienda (layout.tpl, mrNameHit) reordena
// poniendo primero lo que se LLAMA como lo buscado: "Cafeina ..." tiene " cafe" en el nombre y "Capsulas Dolce Gusto
// Nescafe" no, asi que las cafeinas pasaban por encima del cafe. Lacteos no lo necesita: ahi la tienda no reordena.
// Mascotas: buscando "perro" subían el vino Perro Callejero y, con "gato", los auriculares "Orejas De Gato".
const SR_SOLO_RUBRO = new Set(['cafe', 'mascotas']);
// lacteos incluye las leches infantiles (van despues de las comunes); al reves no.
const SR_TYPE_FAMILY = { 'lacteos': ['leches-infantiles'] };

function srTipoPorQuery(qNorm) {
  const w = qNorm.split(' ').filter(Boolean);
  const has = (list) => w.some(x => list.indexOf(x) !== -1);
  if (has(['nutrilon', 'profutura', 'nutricia'])) return 'leches-infantiles';
  if (has(['leche', 'leches']) && has(['formula', 'formulas'])) return 'leches-infantiles';
  if (has(['leche', 'leches', 'formula', 'formulas']) &&
      has(['bebe', 'bebes', 'infantil', 'infantiles', 'maternizada', 'maternizadas', 'lactante', 'lactantes', 'inicio', 'continuacion'])) {
    return 'leches-infantiles';
  }
  // "dulce de leche", "cafe con leche" y "sacaleche" son otra cosa
  if (has(['leche', 'leches', 'lacteo', 'lacteos', 'chocolatada', 'chocolatadas']) && !has(['dulce', 'cafe', 'sacaleche'])) return 'lacteos';
  // Solo la query generica ("cafe", "nestle"). "cafe starbucks" o "barra sabor cafe" siguen la busqueda comun: los
  // productos del rubro llevan "cafe" en searchKey (el type), asi que igual aparecen.
  if (has(['cafe', 'cafes', 'nestle']) && w.every(x => SR_GENERICAS['cafe'].indexOf(x) !== -1)) return 'cafe';
  // Igual que el café: solo la query genérica ("perro", "cosas para gatos"); "cama perro" sigue la búsqueda común.
  if (has(['mascota', 'mascotas', 'perro', 'perros', 'perrito', 'perritos', 'gato', 'gatos', 'gatito', 'gatitos', 'cachorro', 'cachorros']) &&
      w.every(x => SR_GENERICAS['mascotas'].indexOf(x) !== -1)) return 'mascotas';
  return null;
}

// Etapa de Nutrilon Profutura: 1 = 0 a 6 meses, 2 = 6 a 12, 3 = 1 a 2 anos.
// "nutrilon 1" traia tambien la 3 ("... 1 A 2 Años").
function srEtapaQuery(qNorm) {
  if (!/\b(nutrilon|profutura|etapa|fase|formula|infantil|bebe)\b/.test(qNorm)) return null;
  if (/\b0 a 6\b/.test(qNorm)) return 1;
  if (/\b6 a 12\b/.test(qNorm)) return 2;
  if (/\b(1 a 2|12 a 24)\b/.test(qNorm)) return 3;
  const d = (qNorm.match(/(?:^|\s)([1-4])(?=\s|$)/g) || []).map(x => x.trim());
  const unicas = d.filter((x, i) => d.indexOf(x) === i);
  return unicas.length === 1 ? Number(unicas[0]) : null;
}
function srEtapaNombre(nameKey) {
  const m = String(nameKey || '').match(/\b(?:profutura|nutrilon) ([1-4])\b/);
  return m ? Number(m[1]) : null;
}

// Frases del nombre que NO cuentan como la palabra buscada: buscando "leche", el
// "Dulce de Leche" de una salsa o el "Cafe con Leche" de un shake no son leche.
function srNombreParaQuery(nameKey, qNorm) {
  if (/\bleche/.test(qNorm) && !/\b(dulce|cafe)\b/.test(qNorm)) {
    return String(nameKey || '').replace(/\bdulce (de )?leche\b|\bcon leche\b/g, ' ').replace(/\s+/g, ' ').trim();
  }
  return nameKey;
}

// ============== STEMMING ES ==============
// El matching era literal (substring/prefijo), asi que "barrita" no encontraba
// "Barras" ni al reves: en castellano el plural (-s/-es) y el diminutivo
// (-ita/-ito/-illa) generan palabras que no se contienen entre si.
// srStem lleva query y catalogo a la MISMA raiz:
//   barras -> barra -> barr      barritas -> barrita -> barr
//   proteinas -> proteina -> protein     creatine -> creatin
function srStem(w) {
  if (!w || w.length < 4) return w || '';
  var x = w;
  // plural
  if (x.length > 5 && x.slice(-2) === 'es') x = x.slice(0, -2);
  else if (x.length > 4 && x.slice(-1) === 's') x = x.slice(0, -1);
  // diminutivo — solo si lo que queda sigue siendo distintivo (>=4).
  // Sin este piso, "gomita" quedaba en "gom" y traia "Dardos de Goma".
  var dim = x.replace(/(?:cit|cill|it|ill)[aeo]$/, '');
  if (dim.length >= 4) x = dim;
  // vocal final (barra -> barr, proteina -> protein, creatine -> creatin)
  if (x.length > 4 && 'aeiou'.indexOf(x.slice(-1)) !== -1) x = x.slice(0, -1);
  return x;
}

function srStemPhrase(str) {
  return String(str || '').split(' ').map(srStem).join(' ');
}

// ============== SINONIMOS ==============
// Grupos de terminos equivalentes. Nacen de mirar el catalogo real: esta partido
// entre ingles y castellano, asi que buscar "proteina" (104 productos) se perdia
// los 180 que se llaman "Protein". Cada grupo se compara por RAIZ, asi que no hace
// falta listar plurales ni diminutivos (eso ya lo hace srStem).
// Regla al agregar: solo terminos que EXISTEN en el catalogo. Meter palabras que
// no aparecen no suma recall y solo agranda el riesgo de traer cosas de mas.
const SR_SYNONYMS = [
  ['proteina', 'protein', 'whey'],
  ['colageno', 'collagen'],
  ['magnesio', 'magnesium'],
  ['energia', 'energy', 'energetica', 'energizante'],
  ['vegano', 'vegana', 'vegan', 'plant based'],
  ['multivitaminico', 'multivitamina', 'multivitamin'],
  ['polvo', 'powder'],
  ['mani', 'peanut', 'manteca de mani', 'mantequilla de mani', 'pasta de mani'],
  ['gomitas', 'gummies', 'gummy'],
  ['oxido nitrico', 'nitrico', 'pump'],
  ['entreno', 'entrenamiento', 'workout', 'preentreno'],
  ['recuperacion', 'recovery'],
  ['quemador', 'termogenico', 'fat burner', 'carnitina', 'adelgazar'],
  ['ganador', 'gainer', 'mass gainer'],
  ['barra', 'bar', 'barrita'],
  ['vaso', 'shaker'],
  ['aceite de pescado', 'fish oil', 'omega'],
  ['sin tacc', 'sin gluten', 'gluten free', 'celiaco'],
  ['sin azucar', 'sugar free', 'zero azucar'],
  ['aminoacidos', 'amino', 'bcaa'],
  ['cafeina', 'caffeine'],
  ['isotonico', 'electrolitos', 'hidratacion'],
  ['pastillero', 'organizador de pastillas'],
  ['creatina', 'creatine', 'monohidrato'],
  // "on" es Optimum Nutrition ("Proteína On Gold Standard"). Con las busquedas cortas por
  // comienzo de palabra (srContiene), "on" sola ya no entra por el "Nutrition" de cualquier nombre.
  ['on', 'optimum'],
  // "leche proteica" / "snack proteico": el catalogo dice "Protein". Grupo aparte para que
  // buscar "proteina" siga igual (el indice se queda con el primer grupo de cada raiz).
  ['proteica', 'proteico', 'protein', 'proteina'],
  // el de Ena se llama "Trans Resverastrol": buscando "resveratrol" no salía (20/10/2026)
  ['resveratrol', 'resverastrol'],
  // 11/12/2026: la cápsula se llama "Au Lait"; buscando "cafe con leche" salía solo la descremada
  ['cafe con leche', 'au lait'],
  // 18/12/2026, Ditron: las camas y correas dicen "Mascotas" y no "perro"; los secamanos se llaman de las dos formas
  ['perro', 'mascota', 'gato'],
  ['secamanos', 'secador de manos']
];

// raiz del termino -> todas las raices de su grupo (incluida la propia)
const SR_SYN_INDEX = (function () {
  const idx = {};
  for (let g = 0; g < SR_SYNONYMS.length; g++) {
    const stems = SR_SYNONYMS[g].map(t => srStemPhrase(srNorm(t))).filter(Boolean);
    for (let i = 0; i < stems.length; i++) {
      if (!idx[stems[i]]) idx[stems[i]] = stems;
    }
  }
  return idx;
})();

// Por cada palabra de la query devuelve las raices ACEPTABLES (la propia + sinonimos).
// Si la query entera es un termino conocido ("oxido nitrico"), se expande como una sola.
function srSynAlts(qNorm) {
  const whole = SR_SYN_INDEX[srStemPhrase(qNorm)];
  if (whole) return [whole.slice()];
  return qNorm.split(' ').filter(Boolean).map(function (w) {
    const st = srStem(w);
    const g = SR_SYN_INDEX[st];
    return g ? g.slice() : [st];
  });
}

// Detecta si la query coincide con un type por alias
function srMatchedType(qNorm) {
  if (!qNorm) return null;
  const lacteo = srTipoPorQuery(qNorm);
  if (lacteo) return lacteo;
  for (const type in SR_TYPE_ALIASES) {
    const aliases = SR_TYPE_ALIASES[type];
    for (let i = 0; i < aliases.length; i++) {
      const a = srNorm(aliases[i]);
      if (!a) continue;
      if (a === qNorm || a.startsWith(qNorm) || qNorm.startsWith(a)) return type;
      // mismo chequeo por raiz: "barritas" tiene que pegarle al alias "barras"
      var as = srStemPhrase(a), qs = srStemPhrase(qNorm);
      if (as && qs && (as === qs || as.startsWith(qs) || qs.startsWith(as))) return type;
    }
  }
  return null;
}

// Infiere type del producto a partir del nombre + categoría (sin tildes, lowercase)
function inferType(name, categoryName) {
  const porNombre = srTipoPorNombre(srNorm(name));
  if (porNombre) return porNombre;
  // "carbon" (parrillas y filtros Ditron, 18/12/2026) contiene el alias 'carbo' de los carbohidratos
  const hay = srNorm((name || '') + ' ' + (categoryName || '')).replace(/\bcarbon(es)?\b/g, ' ');
  if (!hay) return null;
  // Match al primer type cuyo alias aparezca en el hay-string
  for (const type in SR_TYPE_ALIASES) {
    const aliases = SR_TYPE_ALIASES[type];
    for (let i = 0; i < aliases.length; i++) {
      const a = srNorm(aliases[i]);
      if (!a) continue;
      // Los alias de 3 letras o menos van como palabra entera (18/12/2026): 'ron' estaba adentro de "Ditron" y los 573
      // productos Ditron caían en destilados (buscando "whisky" salían cables), 'gin' en "Ginseng" y 'cla' en "Teclado".
      if (a.length <= 3 ? (' ' + hay + ' ').indexOf(' ' + a + ' ') !== -1 : hay.indexOf(a) !== -1) return type;
    }
  }
  return null;
}

// Extrae el primer string utilizable de un campo i18n (TN devuelve { es: "...", pt: "..." })
function pickEs(field) {
  if (!field) return '';
  if (typeof field === 'string') return field;
  if (typeof field === 'object') {
    return field.es || field.es_AR || field.es_MX || field.en || field.pt || Object.values(field)[0] || '';
  }
  return String(field);
}

// Suma stock de variantes (TN: cada variant tiene .stock; null = ilimitado)
function sumStock(product) {
  if (!Array.isArray(product.variants) || product.variants.length === 0) {
    return Number(product.stock || 0);
  }
  let total = 0;
  for (const v of product.variants) {
    // stock null en TN significa "stock ilimitado" → contamos como alto
    if (v.stock === null || v.stock === undefined) return 9999;
    total += Number(v.stock || 0);
  }
  return total;
}

// Primera URL de imagen
function pickImage(product) {
  if (!Array.isArray(product.images) || product.images.length === 0) return '';
  const img = product.images[0];
  return img.src || img.url || '';
}

// Precio EFECTIVO de una variante. TN guarda el precio de LISTA en variant.price y,
// cuando hay oferta, el que realmente se cobra en variant.promotional_price. Leer
// solo .price devolvia el precio inflado (Ivy Bears: $143.626 en vez de $69.999).
function variantPrice(v) {
  const promo = Number(v.promotional_price);
  if (Number.isFinite(promo) && promo > 0) return promo;
  return Number(v.price);
}

// Toma el precio base (mínimo de variantes si hay, sino product.price)
function pickPrice(product) {
  if (Array.isArray(product.variants) && product.variants.length > 0) {
    const prices = product.variants
      .map(variantPrice)
      .filter(n => Number.isFinite(n) && n > 0);
    if (prices.length) return Math.min(...prices);
  }
  return Number(product.promotional_price || product.price || 0);
}

// Precio tachado: el de lista de la variante que define el precio efectivo,
// y solo si realmente hay descuento. null = sin oferta.
function pickCompareAt(product) {
  const eff = pickPrice(product);
  if (!(eff > 0)) return null;
  let list = 0;
  if (Array.isArray(product.variants) && product.variants.length > 0) {
    for (let i = 0; i < product.variants.length; i++) {
      if (variantPrice(product.variants[i]) === eff) {
        list = Number(product.variants[i].price) || 0;
        break;
      }
    }
  } else {
    list = Number(product.price) || 0;
  }
  return list > eff ? list : null;
}

// Nombre de la primera categoría (TN: product.categories[0].name es i18n)
function pickCategoryName(product) {
  if (!Array.isArray(product.categories) || product.categories.length === 0) return '';
  return pickEs(product.categories[0].name);
}

// ============== TIENDANUBE FETCH ==============

// Trae TODOS los productos paginados
async function fetchAllProducts() {
  const all = [];
  const PER_PAGE = 200;
  let page = 1;
  // Hard-cap por seguridad: 50 páginas = 10k productos
  while (page <= 50) {
    const url = `${TN_BASE}/products?per_page=${PER_PAGE}&page=${page}`;
    const res = await tnApiFetch(url, { headers: TN_HEADERS });
    if (!res.ok) {
      const txt = await res.text().catch(() => '');
      throw new Error(`Tiendanube GET /products page=${page} failed: ${res.status} ${txt}`);
    }
    const batch = await res.json();
    if (!Array.isArray(batch) || batch.length === 0) break;
    all.push(...batch);
    if (batch.length < PER_PAGE) break;
    page++;
  }
  return all;
}

// Normaliza el producto TN → forma compacta RAW para el índice cacheado en KV.
// IMPORTANTE: NO se pre-computan brandKey/nameKey/searchKey/types/sales acá
// porque eso infla el payload ~3x (con 1.4k productos pasa de ~300KB a ~1MB+).
// Esos campos se reconstruyen en hydrateItem() después de leer de KV.
function normalizeProduct(p) {
  return {
    id: p.id,
    name: pickEs(p.name),
    brand: p.brand || '',
    price: pickPrice(p),
    compareAt: pickCompareAt(p),
    stock: sumStock(p),
    image: pickImage(p),
    handle: pickEs(p.handle) || p.handle || '',
    categories: Array.isArray(p.categories) ? p.categories.map(c => c.id) : [],
    categoryName: pickCategoryName(p),
    published: p.published === true,
  };
}

// Rehidrata el item raw con los campos derivados que necesita el ranking.
// Se corre en memoria del proceso, no se persiste en KV.
function hydrateItem(raw) {
  const inferred = inferType(raw.name, raw.categoryName);
  const types = inferred ? [inferred] : [];
  const brandKey = srNorm(raw.brand);
  const nameKey = srNorm(raw.name);
  const tipoC = SR_TIPO_C_RE.test(' ' + nameKey.replace(/[^a-z0-9 -]/g, ' ') + ' ') ? ' tipo c' : '';
  const searchKey = srNorm(raw.brand + ' ' + raw.name + ' ' + types.join(' ') + ' ' + raw.categoryName + tipoC);
  const stemKey = srStemPhrase(searchKey);
  const nameStemKey = srStemPhrase(nameKey);
  const item = {
    id: raw.id,
    name: raw.name,
    brand: raw.brand,
    price: raw.price,
    compareAt: raw.compareAt != null ? raw.compareAt : null,
    stock: raw.stock,
    image: raw.image,
    imageRef: raw.imageRef || null,
    refId: raw.refId || null,
    handle: raw.handle,
    categories: raw.categories,
    categoryName: raw.categoryName,
    published: raw.published,
    types,
    brandKey,
    nameKey,
    stemKey,
    nameStemKey,
    searchKey,
  };
  // salesProxy = el viejo hash (marca+nombre). Solo se usa para desempatar entre
  // productos SIN ventas registradas, para que el orden no quede al azar.
  // sales = unidades vendidas de verdad; lo completa el handler con el mapa de KV.
  item.salesProxy = srVendidos(item);
  item.sales = 0;
  return item;
}

// Outlet (4/11/2026): las fotos de un producto "(OUTLET) Nombre - Sabor" son de la unidad real, sacadas con el celular.
// La franja de la home muestra la foto de estudio de la publicación normal (mismo nombre, la variante de ese sabor) y al
// lado la real. Se guarda solo en los del outlet (imageRef), para no agrandar el índice. Sin publicación normal con ese
// nombre, no lleva imageRef y la franja usa la foto propia.
const OUTLET_RE = /^\s*\(outlet\)\s*/i;

function fotosDeReferencia(raw, items) {
  const outlet = items.filter(n => OUTLET_RE.test(n.name));
  if (!outlet.length) return;
  const porNombre = new Map();
  for (const p of raw) {
    const nom = pickEs(p.name);
    if (nom && !OUTLET_RE.test(nom)) porNombre.set(srNorm(nom), p);
  }
  for (const n of outlet) {
    const sin = n.name.replace(OUTLET_RE, '');
    const corte = sin.lastIndexOf(' - ');
    const base = corte > 0 ? sin.slice(0, corte) : sin;
    const sabor = corte > 0 ? srNorm(sin.slice(corte + 3)) : '';
    const normal = porNombre.get(srNorm(base)) || porNombre.get(srNorm(sin));
    // refId (9/11/2026): /superofertas/ ordena por ventas, y una unidad del outlet recién publicada no tiene ventas
    // propias. Cuentan las de la publicación normal con el mismo nombre.
    if (normal) n.refId = normal.id;
    if (!normal || !Array.isArray(normal.images) || normal.images.length === 0) continue;
    let img = null;
    if (sabor && Array.isArray(normal.variants)) {
      const v = normal.variants.find(x => (x.values || []).some(val => srNorm(pickEs(val)) === sabor));
      if (v && v.image_id) img = normal.images.find(i => i.id === v.image_id) || null;
    }
    const foto = img || normal.images[0];
    const src = foto.src || foto.url || '';
    if (src) n.imageRef = src;
  }
}

// Construye el índice (fetch + normalize + filtro publicado/stock) y lo cachea
// en KV en su forma RAW (campos derivados se recomputan al leer).
async function buildIndex() {
  const raw = await fetchAllProducts();
  const normalizedRaw = [];
  for (const p of raw) {
    const n = normalizeProduct(p);
    if (!n.published) continue;
    if (!(n.stock > 0)) continue;
    normalizedRaw.push(n);
  }
  fotosDeReferencia(raw, normalizedRaw);
  // Guardar SÓLO la forma raw, en las dos copias. Cualquiera puede fallar sin cortar la busqueda.
  await rtSet(RT_INDEX_KEY, { builtAt: Date.now(), items: normalizedRaw }, KV_KEEP_SECONDS);
  try {
    await kv.set(KV_CACHE_KEY, normalizedRaw, { ex: KV_KEEP_SECONDS });
    await kv.set(KV_BUILT_AT_KEY, Date.now(), { ex: KV_KEEP_SECONDS });
  } catch (e) {
    console.error('KV set failed:', e.message);
  }
  // Hidratar para el ranking y dejarlo en la memoria de esta instancia
  const index = normalizedRaw.map(hydrateItem);
  _mem = { index, builtAt: Date.now() };
  return index;
}

// ============== MEMORIA DE LA INSTANCIA ==============
// Hasta el 11/10/2026 cada busqueda leia de KV el catalogo entero (~1 MB) y el mapa
// de ventas: 3 pedidos a KV por busqueda. Ese dia KV dejo de responder y, como no
// habia otra copia, CADA busqueda bajaba el catalogo completo de Tiendanube: 21 s
// medidos, contra los 8 s que espera la lupa. Ademas el orden caia al numero inventado.
// Ahora la instancia guarda el indice en memoria (Vercel reusa la instancia entre
// pedidos) y KV queda solo para arrancar una instancia nueva sin esperar.
let _mem = null;          // { index (ya hidratado), builtAt }
let _building = null;     // reconstruccion en curso: las busquedas que llegan juntas la comparten
let _refreshAt = 0;       // ultimo intento de refresco en segundo plano
let _salesMem = null;     // { map, at }
const REFRESH_RETRY_MS = 60 * 1000;
const SALES_MEM_MS = 10 * 60 * 1000;

function buildIndexOnce() {
  if (!_building) _building = buildIndex().finally(() => { _building = null; });
  return _building;
}

// ============== SEGUNDA COPIA: EL CACHE DE VERCEL ==============
// El 12/10/2026 Upstash (KV) rechazaba todo: "This database has reached current Fixed
// plan limits". Sin KV no habia de donde leer las ventas, y "creatina" mostraba primero
// una Body Advance por el numero inventado de respaldo. El cache de las funciones de
// Vercel no necesita cuenta ni plan aparte: hasta 2 MB por clave, por region. No es
// permanente (si se llena borra lo mas viejo), asi que es una copia mas y no el
// reemplazo de KV. Se lee primero porque no gasta la cuota de Upstash.
const RT_INDEX_KEY = 'tn_products_v2_rt';   // { builtAt, items }

async function rtGet(key) {
  try { return await getCache().get(key); }
  catch (e) { console.error('runtime cache get failed:', e.message); return undefined; }
}

async function rtSet(key, value, ttl) {
  try { await getCache().set(key, value, { ttl }); return true; }
  catch (e) { console.error('runtime cache set failed:', e.message); return false; }
}

// El indice que dejo otra instancia en el cache de Vercel, o null.
async function rtIndex() {
  const rt = await rtGet(RT_INDEX_KEY);
  if (!rt || !Array.isArray(rt.items) || rt.items.length === 0) return null;
  return { items: rt.items, builtAt: Number(rt.builtAt || 0) };
}

const KV_SALES_KEY = 'tn_sales_v1';

// Mapa product_id -> unidades vendidas, que deja el cron /api/sales.
async function getSalesMap() {
  const now = Date.now();
  if (_salesMem && now - _salesMem.at < SALES_MEM_MS) return _salesMem.map;
  const valid = (m) => m && typeof m === 'object' && !Array.isArray(m);
  let map = await rtGet(KV_SALES_KEY);
  if (!valid(map)) {
    try { map = await kv.get(KV_SALES_KEY); }
    catch (e) { console.error('KV sales get failed:', e.message); map = null; }
  }
  if (valid(map)) {
    _salesMem = { map, at: now };
    return map;
  }
  // No se pudo leer: se sigue con el ultimo mapa bueno (o sin mapa) y se reintenta en un minuto.
  _salesMem = { map: _salesMem ? _salesMem.map : null, at: now - SALES_MEM_MS + REFRESH_RETRY_MS };
  return _salesMem.map;
}

async function getIndex() {
  // Lo normal: la instancia ya lo tiene. Viejo o no, se sirve ahora y se refresca atras.
  if (_mem) {
    if (!(Date.now() - _mem.builtAt < KV_TTL_SECONDS * 1000)) refreshIndexInBackground();
    return { index: _mem.index, cached: true };
  }
  // Instancia nueva: tomar el que dejo otra instancia. Primero el cache de Vercel, despues KV.
  const rt = await rtIndex();
  if (rt) {
    _mem = { index: rt.items.map(hydrateItem), builtAt: rt.builtAt };
    if (!(Date.now() - _mem.builtAt < KV_TTL_SECONDS * 1000)) refreshIndexInBackground();
    return { index: _mem.index, cached: true };
  }
  try {
    const [cached, builtAt] = await Promise.all([kv.get(KV_CACHE_KEY), kv.get(KV_BUILT_AT_KEY)]);
    if (Array.isArray(cached) && cached.length > 0) {
      // Re-hidratar acá: el cache es raw, el ranking necesita los derivados
      _mem = { index: cached.map(hydrateItem), builtAt: Number(builtAt || 0) };
      if (!(Date.now() - _mem.builtAt < KV_TTL_SECONDS * 1000)) refreshIndexInBackground();
      return { index: _mem.index, cached: true };
    }
  } catch (e) {
    console.error('KV get failed:', e.message);
  }
  // Ni memoria ni ninguna copia: no queda otra que armarlo ya. Una sola vez por instancia.
  const index = await buildIndexOnce();
  return { index, cached: false };
}

// Refresco en segundo plano del indice vencido. Como mucho un intento por minuto
// por instancia. Entre instancias se coordina con un lock en KV que vence solo a
// los 120 s; si KV no responde, cada instancia se refresca por su cuenta.
function refreshIndexInBackground() {
  const now = Date.now();
  if (_building || now - _refreshAt < REFRESH_RETRY_MS) return;
  _refreshAt = now;
  const task = (async () => {
    // ¿Otra instancia ya dejo uno mas nuevo? Se toma ese en vez de ir a Tiendanube.
    const rt = await rtIndex();
    if (_mem && rt && rt.builtAt > _mem.builtAt && Date.now() - rt.builtAt < KV_TTL_SECONDS * 1000) {
      _mem = { index: rt.items.map(hydrateItem), builtAt: rt.builtAt };
      return;
    }
    try {
      const builtAt = Number(await kv.get(KV_BUILT_AT_KEY) || 0);
      if (_mem && builtAt > _mem.builtAt && Date.now() - builtAt < KV_TTL_SECONDS * 1000) {
        const cached = await kv.get(KV_CACHE_KEY);
        if (Array.isArray(cached) && cached.length > 0) {
          _mem = { index: cached.map(hydrateItem), builtAt };
          return;
        }
      }
      const got = await kv.set(KV_LOCK_KEY, '1', { nx: true, ex: 120 });
      if (!got) return;   // otra instancia lo esta armando: se toma de KV en el proximo intento
    } catch (e) {
      console.error('KV refresh check failed:', e.message);
    }
    await buildIndexOnce();
  })().catch(e => console.error('index refresh failed:', e.message));
  // waitUntil mantiene viva la funcion despues de responder hasta que termine.
  try { waitUntil(task); } catch (e) { /* fuera de Vercel no hay contexto de request */ }
}

// ============== RANKING ==============

// Que tan bien matchea la QUERY con el NOMBRE del producto.
// 0 = alguna palabra del nombre empieza con la query ("barra" -> "Barras Proteicas")
// 1 = el nombre la contiene en algun lado
// 2 = no matchea el nombre (entro solo por categoria)
// 0 = palabra del nombre empieza con la query literal
// 1 = el nombre la contiene literal (ver srContiene)
// 2 = match por RAIZ al inicio de palabra ("barritas" vs "Barras")
// 3 = match por raiz en cualquier lado
// 4 = no matchea el nombre (entro solo por categoria)
function srNameRank(p, qNorm, qStems) {
  const nameKey = srNombreParaQuery(p.nameKey, qNorm);
  const nameStemKey = nameKey === p.nameKey ? p.nameStemKey : srStemPhrase(nameKey);
  const words = String(nameKey || '').split(' ');
  for (let i = 0; i < words.length; i++) {
    if (words[i] && words[i].startsWith(qNorm)) return 0;
  }
  if (srContiene(nameKey, qNorm)) return 1;
  if (qStems && qStems.length) {
    const nameStems = String(nameStemKey || '').split(' ');
    const allPrefix = qStems.every(st => nameStems.some(w => w && w.startsWith(st)));
    if (allPrefix) return 2;
    const nameStemStr = String(nameStemKey || '');
    if (qStems.every(st => nameStemStr.indexOf(st) !== -1)) return 3;
  }
  return 4;
}

// "El texto contiene la busqueda". Una busqueda de hasta 4 letras tiene que EMPEZAR una
// palabra: "raw" no es "strawberry", "nac" no es "snacks" y "ema" no es "crema" (13/10/2026:
// buscando la marca RAW salian un amino y un pre-entreno "Strawberry"). Las mas largas siguen
// por substring, que es lo que deja encontrar "isoprot" adentro de un nombre.
function srContiene(texto, qNorm) {
  const t = String(texto || '');
  let i = t.indexOf(qNorm);
  if (qNorm.length > 4) return i !== -1;
  while (i !== -1) {
    if (i === 0 || !/[a-z0-9]/.test(t.charAt(i - 1))) return true;
    i = t.indexOf(qNorm, i + 1);
  }
  return false;
}

function srTier(p, qNorm, typeHit, inStem, inSyn) {
  // Tier 1 — match de type por alias
  if (typeHit && p.types.indexOf(typeHit) !== -1) return 1;
  // Tier 2 — query es exactamente la marca
  if (p.brandKey === qNorm) return 2;
  // Tier 3 — prefijo en alguna palabra de brand/name
  const words = (p.brandKey + ' ' + p.nameKey).split(' ');
  for (let i = 0; i < words.length; i++) {
    if (words[i] && words[i].startsWith(qNorm)) return 3;
  }
  // Tier 4 — contiene en searchKey
  if (srContiene(p.searchKey, qNorm)) return 4;
  // Tier 5 — match por RAIZ (todas las palabras de la query, stemmeadas)
  if (inStem) return 5;
  // Tier 6 — match por SINONIMO (proteina~protein, colageno~collagen, ...)
  if (inSyn) return 6;
  return 0;
}

function rankSearch(index, q, limit) {
  const qNorm = srNorm(q);
  if (!qNorm) return { matches: [], typeHit: null, total: 0 };

  const typeHit = srMatchedType(qNorm);
  // Raices de la query: TODAS tienen que aparecer para considerar match por raiz.
  const qStems = qNorm.split(' ').filter(Boolean).map(srStem).filter(Boolean);
  const qAlts = srSynAlts(qNorm);   // raices aceptables por palabra (con sinonimos)
  const scored = [];
  // Lacteos / leches infantiles: el rubro se arma por reglas precisas (srTipoPorNombre),
  // asi que pertenecer a el pesa MAS que el nombre. Con una query generica ("leche",
  // "leche para bebe") entra el rubro entero; con una especifica, solo lo que la nombra.
  const estricto = !!(typeHit && SR_GENERICAS[typeHit]);
  const familia = typeHit ? [typeHit].concat(SR_TYPE_FAMILY[typeHit] || []) : [];
  const generica = estricto && qNorm.split(' ').every(w => SR_GENERICAS[typeHit].indexOf(w) !== -1);
  const etapa = srEtapaQuery(qNorm);
  // Solo el rubro, si hay algo del rubro con stock: sin camas de perro, "perro" vuelve a buscar por nombre.
  const soloRubro = generica && SR_SOLO_RUBRO.has(typeHit) && index.some(p => familia.indexOf(p.types[0]) !== -1);

  for (let i = 0; i < index.length; i++) {
    const p = index[i];
    if (etapa) {
      const e = srEtapaNombre(p.nameKey);
      if (e && e !== etapa) continue;
    }
    const typeRank = !typeHit ? 2 : (p.types[0] === typeHit ? 0 : (familia.indexOf(p.types[0]) !== -1 ? 1 : 2));
    if (soloRubro && typeRank === 2) continue;
    const inKey = srContiene(p.searchKey, qNorm);
    // Terminos de <=4 letras se comparan como PALABRA COMPLETA: "bar" no debe
    // matchear "barbacoa" ni "gom" traer "goma". Los largos van por substring.
    const stemKey = String(p.stemKey || '');
    const stemWords = stemKey.split(' ');
    const hasStem = function (a) {
      return a.length > 4 ? stemKey.indexOf(a) !== -1 : stemWords.indexOf(a) !== -1;
    };
    const inStem = qStems.length > 0 && qStems.every(hasStem);
    const inSyn = !inStem && qAlts.length > 0 &&
      qAlts.every(alts => alts.some(hasStem));
    const inType = estricto ? (generica && typeRank < 2) : (typeHit && p.types.indexOf(typeHit) !== -1);
    if (!inKey && !inStem && !inSyn && !inType) continue;
    const tier = (estricto && inType) ? 1 : srTier(p, qNorm, typeHit, inStem, inSyn);
    if (!tier) continue;
    scored.push({ p, tier, typeRank, literalHit: inKey ? 0 : 1, nameRank: srNameRank(p, qNorm, qStems), sales: p.sales });
  }

  scored.sort(function (a, b) {
    if (estricto) {
      // del rubro (o su familia) primero; adentro, lo que se llama asi; despues el rubro
      // exacto antes que la familia (la leche comun antes que la infantil); al final ventas
      const aIn = a.typeRank < 2 ? 0 : 1, bIn = b.typeRank < 2 ? 0 : 1;
      if (aIn !== bIn) return aIn - bIn;
      if (a.nameRank !== b.nameRank) return a.nameRank - b.nameRank;
      if (a.typeRank !== b.typeRank) return a.typeRank - b.typeRank;
      return (b.sales - a.sales) || (b.p.salesProxy - a.p.salesProxy);
    }
    if (typeHit) {
      // Con typeHit: los del tipo van primero. Dentro del grupo, manda el NOMBRE
      // (prefijo de palabra > contiene > solo-categoria) y recien despues las ventas.
      // Sin esto, "barra" devolvia geles y pancakes por tener mas ventas que las barras.
      // El NOMBRE manda sobre la pertenencia a la categoria: buscando "gomitas",
      // un producto que se llama "En Gomitas" tiene que ir antes que una barra que
      // solo comparte categoria. Recien despues pesa la categoria, y al final ventas.
      if (a.nameRank !== b.nameRank) return a.nameRank - b.nameRank;
      const aMatch = a.p.types.indexOf(typeHit) !== -1 ? 0 : 1;
      const bMatch = b.p.types.indexOf(typeHit) !== -1 ? 0 : 1;
      if (aMatch !== bMatch) return aMatch - bMatch;
      return (b.sales - a.sales) || (b.p.salesProxy - a.p.salesProxy);
    }
    return (a.tier - b.tier) || (a.literalHit - b.literalHit)
        || (b.sales - a.sales) || (b.p.salesProxy - a.p.salesProxy);
  });

  return {
    matches: scored.slice(0, limit).map(x => x.p),
    typeHit,
    total: scored.length,
    rubro: generica,   // la query pedia el rubro entero: que no lo nombren no es "fallback"
  };
}

// ============== CORRECCION DE TYPOS ==============
// La query se matchea por substring/prefijo, asi que un error al PRINCIPIO de la
// palabra ("kreatina") daba 0 resultados. Acá, solo cuando la busqueda no devuelve
// nada, se busca la palabra mas parecida del catalogo por distancia de edicion.

// Levenshtein acotado: si se pasa de `max` corta y devuelve max+1 (barato).
function srLev(a, b, max) {
  const la = a.length, lb = b.length;
  if (Math.abs(la - lb) > max) return max + 1;
  let prev = new Array(lb + 1);
  for (let j = 0; j <= lb; j++) prev[j] = j;
  for (let i = 1; i <= la; i++) {
    const cur = new Array(lb + 1);
    cur[0] = i;
    let best = cur[0];
    const ca = a.charCodeAt(i - 1);
    for (let j = 1; j <= lb; j++) {
      const cost = ca === b.charCodeAt(j - 1) ? 0 : 1;
      cur[j] = Math.min(prev[j] + 1, cur[j - 1] + 1, prev[j - 1] + cost);
      if (cur[j] < best) best = cur[j];
    }
    if (best > max) return max + 1;
    prev = cur;
  }
  return prev[lb];
}

// Vocabulario = aliases de tipo + palabras de marca/nombre, con frecuencia
// (la frecuencia desempata: "creatina" aparece mucho mas que un typo del catalogo).
let _vocabCache = null;
function srVocab(index) {
  if (_vocabCache && _vocabCache.n === index.length) return _vocabCache.map;
  const map = new Map();
  const add = (w) => {
    if (!w || w.length < 3 || /^\d+$/.test(w)) return;
    map.set(w, (map.get(w) || 0) + 1);
  };
  for (const type in SR_TYPE_ALIASES) {
    const aliases = SR_TYPE_ALIASES[type];
    for (let i = 0; i < aliases.length; i++) {
      // los aliases pesan como si aparecieran mucho: son el vocabulario "oficial"
      const a = srNorm(aliases[i]);
      if (a && a.length >= 3) map.set(a, (map.get(a) || 0) + 500);
    }
  }
  for (let i = 0; i < index.length; i++) {
    const words = (index[i].brandKey + ' ' + index[i].nameKey).split(' ');
    for (let w = 0; w < words.length; w++) add(words[w]);
  }
  _vocabCache = { n: index.length, map };
  return map;
}

// Palabras que NO se corrigen: son nombres reales de marcas y productos que la tienda no vende.
// "Corregirlas" a la palabra mas parecida del catalogo mostraba otra cosa como si fuera lo
// buscado: nutremax -> Nutrex, dhea -> DHA (omega 3), xbody -> Body Advance, galletas ->
// "tabletas", nutrilon (sin stock) -> un whey "Nutriton". Salen del panel de busquedas sin
// resultado (13/10/2026). Si algun dia se venden, la busqueda las encuentra sola y nunca
// llega hasta aca: esta lista solo se mira cuando no hubo ningun resultado.
const SR_NO_CORREGIR = new Set([
  'nutremax', 'dhea', 'xbody', 'galletas', 'galleta', 'galletitas', 'nutrilon',
  'onefit', 'xtrenght', 'xtrengh', 'xtrength', 'raw', 'natier', 'htn', 'pulver', 'sigma', 'goom',
  'ultratech', 'ghost', 'centrum', 'beepure', 'vitatech', 'gomex', 'integralmedica', 'ensure',
  'curflex', 'isogold', 'cbum', 'isopure', 'laddubar', 'zuelo', 'biocass', 'b3st', 'psychotic',
  'psicotic', 'berberina', 'albumina', 'melatonina', 'mermelada',
  'straps', 'strap', 'percarbonato', 'tribulus', 'glicerol', 'glycerol', 'granola',
  'auriculares', 'queratina', 'keratina', 'silimarina', 'psyllium', 'mayonesa', 'boro', 'dmso',
  'tijera', 'alfajor', 'alfajores', 'rompe', 'jueves10',
  // segunda tanda del panel (15/10/2026). canarias -> "calorias", guantes -> "grandes", vitalgy ->
  // "vitalis" y tostadora -> "cortadora" (de pelo) eran las correcciones equivocadas que mostraba.
  'canarias', 'guantes', 'guante', 'vitalgy', 'ghee', 'xtreng',      // las tostadoras salieron el 19/10/2026: ahora se venden
  'huggies', 'membrillo', 'fecula', 'nestum', 'quercetina', 'tudca', 'reishi', 'retinol', 'metilfolato',
  'fitoesterol', 'redufem', 'dicomere', 'ultraflex', 'holomagnesio', 'holo', 'bronsol', 'satial',
  'athomx', 'hochsport', 'bigli', 'lander', 'maverick', 'cutter', 'tender', 'scooter', 'tobogan',
  'patacleta', 'inedito', 'barbacoa', 'insane', 'centrum', 'enzo10', 'eva',
  // respuestas del dueño (15/10/2026): no vende sulfato ferroso ni Hochsport, Satial, Athomx, Bronsol o
  // "Rompe OGT"; "cartina" puede ser creatina o carnitina (la tienda pregunta cual; corregirla daba "cafeina")
  'sulfato', 'ferroso', 'ogt', 'cartina',
  // panel del 20/10/2026: "sara" -> "para" (60 productos cualquiera), "fynutrition" -> "nutrition" (171) y dos
  // esteroides que no se venden ni se van a vender: "anadrol" -> el suplemento "Anabol"
  'sara', 'fynutrition', 'anadrol', 'oxandrolona',
  // panel del 4/11/2026: correcciones que mandaban a otra cosa (avena -> "arena" kinética, pringles -> "ingles",
  // un teclado; dao, la enzima, -> "day", los alfajores Day By Day)
  'avena', 'avenas', 'pringles', 'dao',
  'combo', 'combos',      // no se venden (dueño, 4/11/2026): sin esto se corregían a "como" o "comb"
  // 11/12/2026: se corregía a "espresso" y mostraba cápsulas Dolce Gusto, que no entran en una Nespresso
  'nespresso',
]);

// Formas que la gente escribe y el catalogo no: marcas pegadas ("labsnutrition"), errores que
// la correccion de typos no acierta ("grozs") y el nombre que usa el dueño para un producto
// ("hydromax" = Hydroxy Max de Ena). Igual que en el buscador de la tienda (layout.tpl,
// MR_SINONIMOS). Solo se usan cuando la busqueda original no trajo nada.
const SR_REESCRIBIR = {
  'betalanina': 'beta alanina', 'betaalanina': 'beta alanina',
  'labsnutrition': 'labs nutrition', 'ultramass': 'ultra mass',
  'ivybears': 'ivy bears', 'ivybear': 'ivy bears', 'myprotein': 'my protein',
  'grozs': 'grosz', 'groz': 'grosz', 'grozz': 'grosz',
  'testorona': 'testosterona', 'testoterona': 'testosterona', 'testosterna': 'testosterona',
  'quelat': 'quelado', 'quelato': 'quelado', 'quelatado': 'quelado',
  'hidromax': 'hydroxy max', 'hydromax': 'hydroxy max',
  'ema': 'ena', 'cristina': 'creatina',
  // 15/10/2026
  'ashawanda': 'ashwagandha', 'ashwaganda': 'ashwagandha', 'ivibear': 'ivy bears', 'ivibears': 'ivy bears',
  'onega3': 'omega 3', 'onega': 'omega', 'creatna': 'creatina', 'garger': 'granger', 'mixer': 'licuadora de mano',
  'bigli': 'bisglicinato',     // dicho por el dueño: bisglicinato de magnesio
  // 20/10/2026, igual que el theme. "adelgazar" traía primero un vaso shaker y un aceite (relleno de rubro)
  'thermofuel': 'thermo fuel', 'termofuel': 'thermo fuel', 'carboenergy': 'carbo energy',
  'reverastrol': 'resveratrol', 'revastrol': 'resveratrol', 'revestrol': 'resveratrol', 'resveratol': 'resveratrol',
  'bisciglinato': 'bisglicinato', 'bisglisinato': 'bisglicinato',
  'rasuradora': 'afeitadora', 'rasuradoras': 'afeitadora', 'rasurador': 'afeitadora', 'afeitadoras': 'afeitadora',
  'adelgazar': 'quemador', 'adelgazante': 'quemador', 'adelgazantes': 'quemador', 'crearon': 'creatina',
  // 4/11/2026, igual que el theme. "coq10" no traía la Coenzima Q10
  'creativa': 'creatina', 'creating': 'creatina', 'creatima': 'creatina', 'creantina': 'creatina',
  'glutamine': 'glutamina', 'omega3max': 'omega 3 max', 'electrolitros': 'electrolitos',
  'panquekes': 'pancake', 'panqueke': 'pancake', 'panquques': 'pancake', 'panquque': 'pancake',
  'prtein': 'protein', 'protien': 'protein', 'coq10': 'coenzima q10', 'isolatada': 'isolate', 'isolatado': 'isolate',
  'citruline': 'citrulina', 'citrulline': 'citrulina', 'saleas': 'zalea', 'bbq': 'barbacoa', 'vimanida': 'vitamina',
  // 9/11/2026, igual que el theme
  'creaina': 'creatina', 'magnesii': 'magnesio', 'blisguinato': 'bisglicinato', 'synta': 'syntha',
  'malate': 'malato', 'bns': 'bsn', 'pree': 'pre entreno', 'asha': 'ashwagandha',
  'oulet': 'outlet', 'aulet': 'outlet', 'outled': 'outlet', 'micronized': 'micronizada',
  'minipimer': 'licuadora de mano', 'epson': 'epsom',
  // 11/12/2026, café
  'dolcegusto': 'dolce gusto', 'kitkat': 'kit kat',
};
// Frases: "ganador de peso" (los productos dicen "ganador de masa"), "proteina mutant mass" (el ganador se
// llama asi, sin "proteina"), "creatina por kilo" (dicen "1 kg"; "medio kilo" no se toca) y "omega 3 6 9".
const SR_FRASES = [
  [/ (ganador|aumentador)(es)? de (peso|masa) /g, ' ganador '],
  [/ proteinas? (mutant|ultra|serious) mass /g, ' $1 mass '],
  [/ (por|x|de|un|1) kilos? /g, ' 1 kg '],
  [/ omegas? 3[ -]6[ -](y )?9 /g, ' omega 369 '],
  // 4/11/2026, igual que el theme: marcas con "nutricion", integralmedica separada, "mantequilla de mani",
  // "bcaa polvo", "proteina 3 kilos" y "proteina neutra" (sin sabor)
  [/ (star|gold|natural) nutricion /g, ' $1 nutrition '],
  [/ integral ?medic(a|al|as)? /g, ' integralmedica '],
  [/ (mantequillas?|mantecas?) de mani /g, ' pasta de mani '],
  [/ bcaas? (en )?polvo /g, ' bcaa '],
  [/ ([2-9]|10) kilos? /g, ' $1 kg '],
  [/ proteinas? neutr(a|o|as|os) /g, ' whey protein sin sabor '],
  [/ creatinas? (stat|start|stra|atar|starr) /g, ' creatina star '],
  [/ mr tast(y|e) /g, ' mrs taste '],
  // dicho por el dueño (4/11/2026): las proteínas sin lactosa son las veganas
  [/ (proteinas?|whey) (sin|libre de|0|cero) lactosa /g, ' proteina vegana '],
  // 9/11/2026, igual que el theme: "crear una" (autocorrector), "creatina kilo", creatinas en cápsulas, la de
  // mujer ("Woman Creatina") y la proteína de Nutrex ("Muscle Infusion", sin "proteína" en el nombre)
  [/^ crear una $/, ' creatina '],
  [/ (creatinas?|proteinas?|whey) kilos? /g, ' $1 1 kg '],
  [/ creatinas? (en |de )?(pastillas?|capsulas?|caps) /g, ' creatina capsulas '],
  [/ creatinas? (para )?(mujer|mujeres|femenina|woman) /g, ' woman creatina '],
  [/ proteinas? (de )?nutrex /g, ' nutrex muscle infusion '],
  // 10/12/2026: "l citrulina", "l carnitina", "l glutamina" (con espacio) no traían nada y "l teanina" se corregía
  // a "tetina". La "l" suelta sobra; "l arginina" no pasa por acá porque ya trae la L Arginina.
  [/ l (?=(citrul|carnit|glutam|leucin|teanin|theanin|argin|taurin|tirosin|tyrosin|lisin|lysin))/g, ' '],
  [/ malato de citrulina /g, ' citrulina malato '],
  // 11/12/2026: no hay café molido ni en grano; se muestra el café que hay
  [/ cafes? (molidos?|en granos?|de granos?|tostados?|torrados?) /g, ' cafe '],
];
// Frases que se cambian ANTES de buscar (no solo cuando no hubo nada): la búsqueda original sí trae algo, pero es
// otra cosa. "air fryer" caía en el rubro cocina y la primera era una yogurtera; "freidora sin aceite" traía
// aceites de coco; "cafetera de capsulas", suplementos en cápsulas; "smart tv", inodoros "Smart". "tv" sola es el
// televisor ("soporte tv" no se toca). Igual que MR_FRASES en layout.tpl (19/10/2026).
const SR_ANTES = [
  [/ air ?fr[aeiy]+e?r /g, ' freidora de aire '],
  [/ freidoras? (sin aceite|electricas?) /g, ' freidora de aire '],
  [/ cafeteras? (de |a |para )?capsulas? /g, ' cafetera multicapsula '],
  [/^ (tv|tvs|tele|teles|smart ?tv|smartv|televisiones?) $/, ' televisor '],
  // 20/10/2026: "colageno con vitamina c" traía primero la creatina "Con Colágeno"
  [/ colageno (con |y |mas )?(vitamina |vit )?c /g, ' colageno vitamina c '],
  // 4/11/2026: "whey protein start nutrition" se aflojaba a "protein start" y traía el Ena Starter
  [/ start (nutrition|nutricion) /g, ' star nutrition '],
  // 6/11/2026, búsquedas del Cyber sin resultado: no hay aires acondicionados; con el calor, se muestran los ventiladores.
  // "horno pizzero" traía electro cualquiera (la freidora primero): son los hornos eléctricos. Igual que el theme.
  [/ aires? acondicionados?( split| frio calor| inverter)? /g, ' ventilador '],
  [/^ (split|splits|climatizador|climatizadores|enfriador|enfriadores|aire frio) $/, ' ventilador '],
  [/ hornos? (pizzeros?|para pizzas?|de pizzas?) /g, ' horno '],
  // 10/12/2026, panel: "puzzle", "puzle" y "puzzles" no traían nada; en el catálogo se llaman "Rompecabezas".
  [/ puzz?les? /g, ' rompecabezas '],
  // 11/12/2026, café. Las cápsulas que hay son todas Dolce Gusto, y el café instantáneo es el Nescafé Gold: "capsulas de
  // cafe" traía 2 (las demás no dicen "café") y "cafe soluble", nada. "capuchino" traía solo una cafetera (la cápsula
  // dice "Cappuccino"), "expreso" la cafetera "Expreso" y "cortado" las cortadoras de pelo.
  [/ (capsulas? (de )?cafes?|cafes? (en )?capsulas?) /g, ' dolce gusto '],
  [/ dolce gusto( .*)? dolce gusto /, ' dolce gusto$1 '],   // "capsulas de cafe dolce gusto"
  [/ cafes? (instantaneos?|solubles?) /g, ' nescafe gold '],
  [/ (capuchinos?|capuccinos?|capucinos?|cappucinos?) /g, ' cappuccino '],
  [/ expresos? /g, ' espresso '],
  [/^ cortados? $/, ' cafe cortado '],
  // 18/12/2026, Ditron. "secador de manos" traía secadores de pelo y una aspiradora antes que los 6 "Secamanos" (el
  // sinónimo trae también los que dicen "Secador De Manos"). Los cables y cargadores dicen "Usb C", "Usb-c", "Tipo C",
  // "Tipoc" o "Usb-typec": la búsqueda pasa a "tipo c" y hydrateItem le suma "tipo c" a todos esos nombres.
  [/ secador(es)? (de|para) (las )?manos /g, ' secamanos '],
  [SR_TIPO_C_RE, ' tipo c '],
];
function srAntes(qNorm) {
  let s = ' ' + qNorm + ' ';
  for (let i = 0; i < SR_ANTES.length; i++) s = s.replace(SR_ANTES[i][0], SR_ANTES[i][1]);
  s = s.replace(/\s+/g, ' ').trim();
  return s !== qNorm ? s : null;
}
function srReescribir(qNorm) {
  let changed = false;
  let s = ' ' + qNorm + ' ';
  for (let i = 0; i < SR_FRASES.length; i++) {
    const s2 = s.replace(SR_FRASES[i][0], SR_FRASES[i][1]);
    if (s2 !== s) { s = s2; changed = true; }
  }
  const out = s.split(' ').filter(Boolean).map(function (w) {
    if (!Object.prototype.hasOwnProperty.call(SR_REESCRIBIR, w)) return w;
    changed = true;
    return SR_REESCRIBIR[w];
  });
  return changed ? out.join(' ') : null;
}

// Nombres de producto copiados enteros: "Proteina De Suero Whey Protein Star Nutrition Doypack X 2Lb",
// "Proteina Vegana Gold Nutrition Vainilla 907g Polvo Vainilla x2", "Creatina Hcl 750mg X60 Caps. Sin Sabor x 1"
// (el "x 1" sale del mail de la compra). Ninguno trae nada tal cual: sobran la cantidad pegada a su unidad, la
// variante o una palabra que el nombre no tiene. Con 3 palabras o mas se prueba: primero sin cantidades ni
// repetidas, despues sacando una palabra y despues dos, y se queda con la version que mas productos trae que
// la NOMBREN (no relleno de rubro). Los numeros solos se dejan: "creatina 300" elige el tamaño. Y solo se
// sacan palabras que el catalogo conoce: una desconocida ("hcl", una marca que no se vende) es justo lo que la
// persona busca, y sacarla mostraria otra cosa como si fuera eso.
const SR_CANTIDAD = /^(x|×|x?[0-9]+([.,][0-9]+)?(g|gr|grs|kg|kgs|lb|lbs|mg|ml|cc|l|u|un|caps?|comp)?)$/;
function srNombrados(index, qNorm) {
  const r = rankSearch(index, qNorm, 12);
  const st = qNorm.split(' ').filter(Boolean).map(srStem).filter(Boolean);
  return r.matches.filter(m => srNameRank(m, qNorm, st) < 4).length;
}
function srAflojar(qNorm, index) {
  let w = qNorm.split(' ').filter(Boolean);
  if (w.length < 3 || w.length > 14) return null;
  const limpio = w.filter((x, i) => !(/[a-z×]/.test(x) && SR_CANTIDAD.test(x)) && w.indexOf(x) === i);
  if (limpio.length >= 2 && limpio.length !== w.length && srNombrados(index, limpio.join(' ')) > 0) return limpio.join(' ');
  w = limpio.length >= 2 ? limpio : w;
  if (w.length < 3) return null;
  const vocab = srVocab(index);
  const sacable = (k) => vocab.has(w[k]);
  for (let saca = 1; saca <= 2 && w.length - saca >= 2; saca++) {
    let mejor = null, mejorN = 0;
    const probar = (q) => { const n = srNombrados(index, q); if (n > mejorN) { mejorN = n; mejor = q; } };
    // de atras para adelante: lo ultimo suele ser la variante o el tamaño
    for (let i = w.length - 1; i >= 0; i--) {
      if (!sacable(i)) continue;
      if (saca === 1) probar(w.filter((_, k) => k !== i).join(' '));
      else for (let j = i - 1; j >= 0; j--) if (sacable(j)) probar(w.filter((_, k) => k !== i && k !== j).join(' '));
    }
    if (mejor) return mejor;
  }
  return null;
}

// Corrige palabra por palabra. Devuelve la query corregida o null si no cambio nada.
function srCorrectQuery(qNorm, index) {
  const vocab = srVocab(index);
  const parts = qNorm.split(' ').filter(Boolean);
  if (!parts.length) return null;
  let changed = false;
  const out = parts.map(function (w) {
    if (w.length < 3 || vocab.has(w) || SR_NO_CORREGIR.has(w)) return w;
    const max = w.length >= 7 ? 2 : 1;
    let best = null, bestD = max + 1, bestFreq = -1;
    for (const [v, freq] of vocab) {
      if (Math.abs(v.length - w.length) > max) continue;
      const d = srLev(w, v, max);
      if (d > max) continue;
      if (d < bestD || (d === bestD && freq > bestFreq)) { bestD = d; bestFreq = freq; best = v; }
    }
    if (best) { changed = true; return best; }
    return w;
  });
  return changed ? out.join(' ') : null;
}

// ============== PLACAS DE LA HOME ==============
// La home (19/10/2026) muestra en cada placa "Desde $X", "Hasta X% OFF" o "N productos". Si esos
// numeros quedaran fijos en el theme, al cambiar los precios mostrarian un precio que ya no existe.
// Se calculan aca con el mismo indice de la lupa (publicado y con stock), por categoria de Tiendanube:
// la categoria y todas sus subcategorias. ?placas=creatinas,proteinas,supermercado~bodega
// ("~" resta las categorias que siguen). El CDN de Vercel cachea la respuesta.
const CATS_RT_KEY = 'tn_categories_v1';
const CATS_TTL_MS = 3600 * 1000;
const PLACAS_MAX = 40;
const PLACA_RE = /^[a-z0-9-]+(~[a-z0-9-]+)*$/;
let _catsMem = null;      // { byHandle: { handle: [id] }, hijos: { id: [id] }, at }

async function fetchAllCategories() {
  const all = [];
  for (let page = 1; page <= 20; page++) {
    const r = await tnApiFetch(`${TN_BASE}/categories?per_page=200&page=${page}`, { headers: TN_HEADERS });
    if (r.status === 404) break;   // TN responde 404 cuando la pagina ya no tiene categorias
    if (!r.ok) throw new Error(`Tiendanube GET /categories page=${page} failed: ${r.status}`);
    const batch = await r.json();
    if (!Array.isArray(batch) || batch.length === 0) break;
    all.push(...batch);
    if (batch.length < 200) break;
  }
  return all;
}

function armarArbol(items, at) {
  const byHandle = {}, hijos = {}, porId = {};
  for (const c of items) {
    if (c.h) (byHandle[c.h] = byHandle[c.h] || []).push(c.id);
    if (c.p) (hijos[c.p] = hijos[c.p] || []).push(c.id);
    porId[c.id] = c.h;
  }
  return { byHandle, hijos, porId, at };
}

async function getCategoryTree() {
  if (_catsMem && Date.now() - _catsMem.at < CATS_TTL_MS) return _catsMem;
  let raw = await rtGet(CATS_RT_KEY);
  const sirve = raw && Array.isArray(raw.items) && raw.items.length > 0;
  if (!sirve || Date.now() - Number(raw.at || 0) > CATS_TTL_MS) {
    try {
      const items = (await fetchAllCategories()).map(c => ({ id: c.id, h: pickEs(c.handle), p: c.parent || 0 }));
      if (items.length) { raw = { at: Date.now(), items }; await rtSet(CATS_RT_KEY, raw, KV_KEEP_SECONDS); }
    } catch (e) {
      console.error('categories fetch failed:', e.message);
      if (!sirve && !_catsMem) throw e;      // sin ninguna copia no hay con que calcular
      if (!sirve) return _catsMem;
    }
  }
  _catsMem = armarArbol(raw.items, Number(raw.at || Date.now()));
  return _catsMem;
}

// ids de las categorias con esos handles y de todas sus subcategorias
function conSubcategorias(tree, handles) {
  const ids = [];
  for (const h of handles) for (const id of (tree.byHandle[h] || [])) ids.push(id);
  return subarbol(tree, ids);
}

// esas categorias (por id) y todas sus subcategorias
function subarbol(tree, ids) {
  const out = new Set(), cola = [...ids];
  while (cola.length) {
    const id = cola.pop();
    if (out.has(id)) continue;
    out.add(id);
    for (const hijo of (tree.hijos[id] || [])) cola.push(hijo);
  }
  return out;
}

// { n: productos con stock, desde: precio mas bajo, hasta: mayor descuento real (redondeado para abajo) }
function placasStats(index, tree, specs) {
  const out = {};
  for (const spec of specs) {
    const [h, ...menos] = spec.split('~');
    const si = conSubcategorias(tree, [h]), no = conSubcategorias(tree, menos);
    if (si.size === 0) { out[spec] = null; continue; }
    let n = 0, desde = Infinity, hasta = 0;
    for (const p of index) {
      const cats = p.categories || [];
      if (!cats.some(id => si.has(id)) || cats.some(id => no.has(id))) continue;
      if (!(p.price > 0)) continue;
      n++;
      if (p.price < desde) desde = p.price;
      // + 1e-9: 1 - 800/1000 da 0,19999… y sin esto un 20 % salía 19 %
      if (p.compareAt > p.price) hasta = Math.max(hasta, Math.floor((1 - p.price / p.compareAt) * 100 + 1e-9));
    }
    out[spec] = n ? { n, desde: Math.round(desde), hasta } : { n: 0, desde: null, hasta: 0 };
  }
  return out;
}

async function placasHandler(res, placasQ) {
  const specs = [...new Set(placasQ.split(',').map(s => s.trim().toLowerCase()).filter(Boolean))];
  if (specs.length === 0 || specs.length > PLACAS_MAX || specs.some(s => s.length > 120 || !PLACA_RE.test(s))) {
    return res.status(400).json({ ok: false, error: 'bad_placas' });
  }
  const [{ index }, tree] = await Promise.all([getIndex(), getCategoryTree()]);
  res.setHeader('Cache-Control', 'public, max-age=300, s-maxage=900, stale-while-revalidate=86400');
  return res.status(200).json({ placas: placasStats(index, tree, specs), at: tree.at });
}

// ============== PRODUCTOS POR ID ==============
// Las páginas de marca con escenas (Kanji, 20/10/2026) muestran precio y link de productos puntuales que pueden no estar
// en la primera página de la grilla. ?ids=1,2,3 devuelve los que están publicados y con stock (los que faltan = sin stock).
async function idsHandler(res, idsQ) {
  const ids = [...new Set(idsQ.split(',').map(s => s.trim()).filter(s => /^\d{1,12}$/.test(s)))];
  if (ids.length === 0 || ids.length > 80) return res.status(400).json({ ok: false, error: 'bad_ids' });
  const { index } = await getIndex();
  const quiero = new Set(ids.map(Number));
  const productos = index.filter(p => quiero.has(Number(p.id))).map(p => ({
    id: p.id, name: p.name, price: p.price, compareAt: p.compareAt != null ? p.compareAt : null, stock: p.stock, image: p.image, handle: p.handle,
  }));
  res.setHeader('Cache-Control', 'public, max-age=300, s-maxage=600, stale-while-revalidate=86400');
  return res.status(200).json({ productos });
}

// ============== PRODUCTOS DE UNA CATEGORÍA ==============
// La franja de Super Ofertas de la home (4/11/2026) muestra productos de /superofertas/, que tiene dos subcategorías
// (Outlet y Liquidación) y adentro de cada una, una por rubro. ?cat=superofertas&limit=6 devuelve los publicados y con stock
// de esa categoría y sus subcategorías, primero los de más descuento. "rama" = la subcategoría directa en la que está cada
// uno (outlet, liquidacion), para el sello de la tarjeta.
// "ventas" (9/11/2026) = unidades vendidas en 90 días de esa publicación, más las de la publicación normal con el mismo
// nombre si es una unidad del outlet (refId). La página /superofertas/ pide todo (limit hasta 300) y ordena con eso.
const CAT_RE = /^[a-z0-9-]{1,80}$/;

// "rubro" (12/11/2026): Super Ofertas filtra por rubro (Suplementos, Supermercado, Electro-Hogar…). Tiendanube no le pasa
// al theme las categorías de cada producto, así que lo calcula la API. El dueño deja las publicaciones de oferta también en
// su categoría de siempre, y el rubro sale de ahí. Si no tiene ninguna (las medias, una unidad del outlet cargada solo en
// Super Ofertas), va por el nombre (ropa) y después por la marca o el tipo: el rubro donde está la mayoría de los otros
// productos de esa marca o de ese tipo. Sin nada de eso, "otros".
const RUBRO_RAICES = [
  ['suplementos', 'suplementos'], ['supermercado', 'supermercado'], ['bodega', 'supermercado'],
  ['electro-hogar', 'electro-hogar'], ['bebes-y-juguetes', 'bebes-y-juguetes'], ['bicicletas', 'bicicletas'],
];
const ROPA_RE = /\b(medias|remeras?|gorras?|buzos?|camperas?|calzas?|musculosas?|camisetas?|zapatillas?|ojotas?)\b/;

function rubrosDe(index, tree) {
  const sets = RUBRO_RAICES.map(([h, r]) => ({ r, ids: conSubcategorias(tree, [h]) }));
  const porCats = cats => { const s = sets.find(x => (cats || []).some(id => x.ids.has(id))); return s ? s.r : null; };
  let mayoria = null;   // { marca: {clave: rubro}, tipo: {...} }, se arma la primera vez que hace falta
  const armarMayoria = () => {
    const cuenta = { marca: {}, tipo: {} };
    for (const p of index) {
      const r = porCats(p.categories);
      if (!r) continue;
      const claves = [['marca', p.brandKey], ['tipo', (p.types || [])[0]]];
      for (const [k, v] of claves) {
        if (!v) continue;
        const c = (cuenta[k][v] = cuenta[k][v] || {});
        c[r] = (c[r] || 0) + 1;
      }
    }
    const gana = m => { const o = {}; for (const v in m) o[v] = Object.keys(m[v]).sort((a, b) => m[v][b] - m[v][a])[0]; return o; };
    return { marca: gana(cuenta.marca), tipo: gana(cuenta.tipo) };
  };
  return p => {
    const r = porCats(p.categories);
    if (r) return r;
    if (ROPA_RE.test(srNorm(p.name))) return 'ropa';
    mayoria = mayoria || armarMayoria();
    return (p.brandKey && mayoria.marca[p.brandKey]) || ((p.types || [])[0] && mayoria.tipo[p.types[0]]) || 'otros';
  };
}

async function catHandler(res, catQ, limitQ) {
  const h = catQ.toLowerCase();
  if (!CAT_RE.test(h)) return res.status(400).json({ ok: false, error: 'bad_cat' });
  const n = parseInt(limitQ, 10);
  const limit = Number.isFinite(n) && n > 0 && n <= 300 ? n : 12;
  const [{ index }, tree, salesMap] = await Promise.all([getIndex(), getCategoryTree(), getSalesMap()]);
  const vendidas = id => { const u = salesMap ? Number(salesMap[id]) : 0; return Number.isFinite(u) && u > 0 ? u : 0; };
  const raices = tree.byHandle[h] || [];
  const todas = subarbol(tree, raices);
  const ramas = [];
  for (const r of raices) for (const hijo of (tree.hijos[r] || [])) ramas.push({ h: tree.porId[hijo] || '', ids: subarbol(tree, [hijo]) });
  const off = p => (p.compareAt > p.price ? 1 - p.price / p.compareAt : 0);
  const rubro = rubrosDe(index, tree);
  const productos = index
    .filter(p => p.price > 0 && (p.categories || []).some(id => todas.has(id)))
    .sort((a, b) => off(b) - off(a) || a.price - b.price)
    .slice(0, limit)
    .map(p => {
      const rama = ramas.find(r => p.categories.some(id => r.ids.has(id)));
      return {
        id: p.id, name: p.name, price: p.price, compareAt: p.compareAt != null ? p.compareAt : null, stock: p.stock,
        image: p.image, imageRef: p.imageRef, handle: p.handle, rama: rama ? rama.h : null,
        ventas: vendidas(p.id) + (p.refId ? vendidas(p.refId) : 0), rubro: rubro(p),
      };
    });
  res.setHeader('Cache-Control', 'public, max-age=300, s-maxage=600, stale-while-revalidate=86400');
  return res.status(200).json({ productos, existe: raices.length > 0, at: tree.at });
}

// ============== HANDLER ==============

export default async function handler(req, res) {
  // CORS
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Access-Control-Allow-Methods', 'GET, OPTIONS');
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type');

  if (req.method === 'OPTIONS') {
    return res.status(204).end();
  }
  if (req.method !== 'GET') {
    return res.status(405).json({ ok: false, error: 'method_not_allowed' });
  }

  try {
    const placasQ = String(req.query?.placas || '').trim();
    if (placasQ) return await placasHandler(res, placasQ);
    const idsQ = String(req.query?.ids || '').trim();
    if (idsQ) return await idsHandler(res, idsQ);
    const catQ = String(req.query?.cat || '').trim();
    if (catQ) return await catHandler(res, catQ, req.query?.limit);

    const q = String(req.query?.q || '').trim();
    const limitRaw = parseInt(req.query?.limit, 10);
    const limit = Number.isFinite(limitRaw) && limitRaw > 0 && limitRaw <= 100 ? limitRaw : 10;

    if (!q) {
      return res.status(400).json({ ok: false, error: 'missing_query' });
    }

    const { index, cached } = await getIndex();

    // Ventas reales. Si el cron todavia no corrio, se cae a la aproximacion vieja
    // en vez de dejar todo en cero (que haria colapsar el orden).
    const salesMap = await getSalesMap();
    for (let i = 0; i < index.length; i++) {
      const it = index[i];
      if (salesMap) {
        const real = Number(salesMap[it.id]);
        it.sales = Number.isFinite(real) && real > 0 ? real : 0;
      } else {
        it.sales = it.salesProxy;
      }
    }

    let result = rankSearch(index, q, limit);
    let didYouMean = null;
    const antes = srAntes(srNorm(q));
    if (antes) {
      const r2 = rankSearch(index, antes, limit);
      if (r2.total > 0) { result = r2; didYouMean = antes; }
    }

    // Sin resultados -> primero las formas conocidas ("labsnutrition" -> "labs nutrition") y
    // despues la correccion de typos ("kreatina" -> "creatina"). Se queda con la primera que trae algo.
    // Si lo que hay es solo relleno de rubro (ningun producto se llama asi), tambien se prueban las formas
    // conocidas y aflojar la busqueda, pero solo se aceptan si traen productos que la nombren.
    const qn = srNorm(q);
    const soloRelleno = !didYouMean && result.total > 0 && !result.rubro && srNombrados(index, qn) === 0;
    if (!didYouMean && (result.total === 0 || soloRelleno)) {
      const intentos = [() => srReescribir(qn), () => (result.total === 0 ? srCorrectQuery(qn, index) : null), () => srAflojar(qn, index)];
      for (let i = 0; i < intentos.length && !didYouMean; i++) {
        const fixed = intentos[i]();
        if (!fixed || fixed === qn) continue;
        const retry = rankSearch(index, fixed, limit);
        if (retry.total > 0 && (result.total === 0 || srNombrados(index, fixed) > 0)) { result = retry; didYouMean = fixed; }
      }
    }

    // fallback = hay resultados pero NINGUNO matchea el nombre (entraron solo por
    // categoria). El cliente usa esto para el rotulo "no hay X con stock, te puede servir".
    const effectiveQ = srNorm(didYouMean || q);
    const effStems = effectiveQ.split(' ').filter(Boolean).map(srStem).filter(Boolean);
    const nameMatched = result.matches.filter(m => srNameRank(m, effectiveQ, effStems) < 4).length;
    const fallback = result.total > 0 && nameMatched === 0 && !result.rubro;

    // Bug 5: mapear matches a campos públicos (saca brandKey/nameKey/searchKey/types/sales/published/categories)
    const publicMatches = result.matches.map(p => ({
      id: p.id,
      name: p.name,
      brand: p.brand,
      price: p.price,
      compareAt: p.compareAt != null ? p.compareAt : null,
      stock: p.stock,
      image: p.image,
      handle: p.handle,
      salesScore: p.sales,
      unitsSold: p.sales,
    }));

    // Bug 1: typeHit como objeto {key, label, handle} en vez de string crudo
    const typeHitObj = result.typeHit
      ? { key: result.typeHit, label: SR_TYPE_LABEL[result.typeHit] || result.typeHit, handle: result.typeHit }
      : null;

    res.setHeader('Cache-Control', 'public, max-age=300');
    return res.status(200).json({
      matches: publicMatches,
      total: result.total,
      typeHit: typeHitObj,
      didYouMean,
      fallback,
      cached,
    });
  } catch (err) {
    console.error('search error:', err);
    return res.status(500).json({ ok: false, error: 'server_error', detail: String(err.message || err) });
  }
}
