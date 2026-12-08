// POST /api/couleurs — « Jeu des 4 couleurs » (couleurs/index.html), atelier d'équipe sur les
// styles de management. Indépendant de l'app Panthéon : ses propres tables (préfixe
// couleurs_), même base Neon (DATABASE_URL), même clé propriétaire (OWNER_PREVIEW_KEY) pour
// l'espace animation — rien à configurer en plus.
//
// Corps JSON { action, jeu, ... }. Chacun peut voter pour n'importe quel collègue du même jeu.
// (Les colonnes groupe et manager existent encore en base mais ne sont plus utilisées.)
// Actions publiques (participants) : liste, inscrire (nom tapé librement), prendre, enregistrer, membres (avec la sélection de 5 collègues proposés), passer, voter, resultat.
//   Un participant « prend » un nom de la liste préparée par l'animatrice et reçoit un jeton
//   secret, exigé ensuite pour envoyer ses scores, voter ou lire son résultat.
// Actions animatrice (en-tête x-owner-preview-key = OWNER_PREVIEW_KEY) : admin_check,
//   admin_groupes, admin_creer, admin_cloturer, admin_votes (ouvrir/fermer les votes), admin_saisir (questionnaire papier), admin_lire, admin_ajouter, admin_supprimer, admin_liberer.
const crypto = require("crypto");
const { neon } = require("@neondatabase/serverless");

let cachedSql = null;
function sql(){
  if(!cachedSql){
    if(!process.env.DATABASE_URL) throw new Error("Variable d'environnement manquante : DATABASE_URL");
    cachedSql = neon(process.env.DATABASE_URL);
  }
  return cachedSql;
}

let schemaReady = false;
async function ensureSchema(){
  if(schemaReady) return;
  const db = sql();
  await db`
    CREATE TABLE IF NOT EXISTS couleurs_participants (
      id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
      token UUID NOT NULL DEFAULT gen_random_uuid(),
      session TEXT NOT NULL,
      nom TEXT NOT NULL,
      prenom TEXT NOT NULL DEFAULT '',
      groupe TEXT NOT NULL DEFAULT '',
      manager BOOLEAN NOT NULL DEFAULT false,
      claimed_at TIMESTAMPTZ,
      s SMALLINT[],
      created_at TIMESTAMPTZ NOT NULL DEFAULT now()
    );
  `;
  await db`CREATE INDEX IF NOT EXISTS couleurs_participants_session ON couleurs_participants (session, groupe);`;
  await db`
    CREATE TABLE IF NOT EXISTS couleurs_votes (
      voter UUID NOT NULL REFERENCES couleurs_participants(id) ON DELETE CASCADE,
      target UUID NOT NULL REFERENCES couleurs_participants(id) ON DELETE CASCADE,
      color SMALLINT NOT NULL CHECK (color BETWEEN 0 AND 3),
      created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
      PRIMARY KEY (voter, target),
      CHECK (voter <> target)
    );
  `;
  // Un « groupe » (= une séance) par valeur de jeu ; clôturé = plus de choix de nom, de réponses ni de votes
  await db`
    CREATE TABLE IF NOT EXISTS couleurs_sessions (
      jeu TEXT PRIMARY KEY,
      nom TEXT NOT NULL,
      created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
      closed_at TIMESTAMPTZ
    );
  `;
  await db`ALTER TABLE couleurs_sessions ADD COLUMN IF NOT EXISTS votes_ouverts BOOLEAN NOT NULL DEFAULT false;`;
  // « Je ne le connais pas assez » : collègue retiré de la sélection proposée
  await db`
    CREATE TABLE IF NOT EXISTS couleurs_passes (
      voter UUID NOT NULL REFERENCES couleurs_participants(id) ON DELETE CASCADE,
      target UUID NOT NULL REFERENCES couleurs_participants(id) ON DELETE CASCADE,
      PRIMARY KEY (voter, target)
    );
  `;
  await db`ALTER TABLE couleurs_votes ADD COLUMN IF NOT EXISTS color2 SMALLINT CHECK (color2 BETWEEN 0 AND 3);`;
  schemaReady = true;
}

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const isUuid = v => typeof v === "string" && UUID_RE.test(v);
const txt = (v, max) => (typeof v === "string" ? v.trim().slice(0, max) : "");
const jeuOf = v => (typeof v === "string" && /^[\w-]{1,40}$/.test(v) ? v : null);
const scoresOk = s => Array.isArray(s) && s.length === 4 &&
  s.every(x => Number.isInteger(x) && x >= 0 && x <= 20) && s.reduce((a, b) => a + b, 0) === 20;
const nomAffiche = p => (p.prenom ? p.prenom.trim()[0].toUpperCase() + ". " : "") + p.nom;

async function groupe(db, jeu){
  const rows = await db`SELECT jeu, nom, closed_at, votes_ouverts FROM couleurs_sessions WHERE jeu = ${jeu}`;
  return rows[0] || null;
}
const ferme = g => !!(g && g.closed_at);

function isOwner(req){
  const expected = process.env.OWNER_PREVIEW_KEY;
  const given = req.headers["x-owner-preview-key"];
  if(!expected || typeof given !== "string") return false;
  const a = Buffer.from(given), b = Buffer.from(expected);
  return a.length === b.length && crypto.timingSafeEqual(a, b);
}

// Participant authentifié par son jeton (jamais par son seul identifiant).
async function moi(db, id, token){
  if(!isUuid(id) || !isUuid(token)) return null;
  const rows = await db`
    SELECT id, session, s FROM couleurs_participants
    WHERE id = ${id} AND token = ${token} AND claimed_at IS NOT NULL
  `;
  return rows[0] || null;
}

// Répartition équilibrée : chacun se voit proposer QUOTA collègues, et chacun en reçoit ≈ QUOTA.
// Les participants sont placés sur un cercle dans un ordre pseudo-aléatoire stable (hachage de
// l'id) ; on propose les suivants sur le cercle, en sautant ceux marqués « je ne connais pas ».
const QUOTA = 5;
const ordre = id => crypto.createHash("sha1").update(String(id)).digest("hex");
function selection(meId, tous, passes){
  const ring = tous.slice().sort((a, b) => (ordre(a.id) < ordre(b.id) ? -1 : 1));
  const i = ring.findIndex(p => p.id === meId), out = new Set();
  for(let k = 1; k < ring.length && out.size < QUOTA; k++){
    const p = ring[(i + k) % ring.length];
    if(!passes.has(p.id)) out.add(p.id);
  }
  return out;
}

function similarite(a, b){
  const ta = a.reduce((x, y) => x + y, 0) || 1, tb = b.reduce((x, y) => x + y, 0) || 1;
  return 1 - a.reduce((acc, x, i) => acc + Math.abs(x / ta - b[i] / tb), 0) / 2;
}

module.exports = async function handler(req, res){
  res.setHeader("Cache-Control", "no-store");
  if(req.method !== "POST"){ res.status(405).json({ error: "Méthode non autorisée." }); return; }
  const body = req.body || {};
  const action = body.action;
  const jeu = jeuOf(body.jeu);
  if(!jeu){ res.status(400).json({ error: "Jeu invalide." }); return; }

  try {
    await ensureSchema();
    const db = sql();

    // ---------- Animatrice ----------
    if(typeof action === "string" && action.startsWith("admin_")){
      if(!isOwner(req)){ res.status(401).json({ error: "Clé invalide." }); return; }

      if(action === "admin_check"){ res.status(200).json({ ok: true }); return; }

      if(action === "admin_groupes"){
        // Rattrape les jeux créés avant l'existence des groupes
        await db`
          INSERT INTO couleurs_sessions (jeu, nom)
          SELECT DISTINCT session, session FROM couleurs_participants ON CONFLICT (jeu) DO NOTHING
        `;
        const groupes = await db`
          SELECT g.jeu, g.nom, g.created_at, g.closed_at,
                 count(p.id)::int AS inscrits, count(p.s)::int AS termines
          FROM couleurs_sessions g LEFT JOIN couleurs_participants p ON p.session = g.jeu
          GROUP BY g.jeu ORDER BY g.created_at DESC
        `;
        res.status(200).json({ groupes });
        return;
      }

      if(action === "admin_creer"){
        const nom = txt(body.nom, 60);
        if(!nom){ res.status(400).json({ error: "Nom du groupe manquant." }); return; }
        const base = nom.normalize("NFD").replace(/[\u0300-\u036f]/g, "").toLowerCase()
          .replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "").slice(0, 28) || "groupe";
        const code = base + "-" + crypto.randomBytes(3).toString("hex");   // lien difficile à deviner
        await db`INSERT INTO couleurs_sessions (jeu, nom) VALUES (${code}, ${nom})`;
        res.status(200).json({ jeu: code, nom });
        return;
      }

      if(action === "admin_cloturer"){
        await db`INSERT INTO couleurs_sessions (jeu, nom) VALUES (${jeu}, ${jeu}) ON CONFLICT (jeu) DO NOTHING`;
        if(body.ferme === true) await db`UPDATE couleurs_sessions SET closed_at = now() WHERE jeu = ${jeu}`;
        else await db`UPDATE couleurs_sessions SET closed_at = NULL WHERE jeu = ${jeu}`;
        res.status(200).json({ ok: true });
        return;
      }

      if(action === "admin_votes"){
        await db`INSERT INTO couleurs_sessions (jeu, nom) VALUES (${jeu}, ${jeu}) ON CONFLICT (jeu) DO NOTHING`;
        await db`UPDATE couleurs_sessions SET votes_ouverts = ${body.ouvert === true} WHERE jeu = ${jeu}`;
        res.status(200).json({ ok: true });
        return;
      }

      if(action === "admin_lire"){
        const participants = await db`
          SELECT id, nom, prenom, claimed_at, s FROM couleurs_participants
          WHERE session = ${jeu} ORDER BY nom, prenom
        `;
        const votes = await db`
          SELECT v.target, v.color, v.color2 FROM couleurs_votes v
          JOIN couleurs_participants p ON p.id = v.target WHERE p.session = ${jeu}
        `;
        const g = await groupe(db, jeu);
        res.status(200).json({ participants, votes, nom: g ? g.nom : jeu, ferme: ferme(g), votes_ouverts: !!(g && g.votes_ouverts) });
        return;
      }

      if(action === "admin_ajouter"){
        await db`INSERT INTO couleurs_sessions (jeu, nom) VALUES (${jeu}, ${jeu}) ON CONFLICT (jeu) DO NOTHING`;
        const list = Array.isArray(body.personnes) ? body.personnes.slice(0, 300) : [];
        let added = 0;
        for(const p of list){
          const nom = txt(p && p.nom, 60);
          if(!nom) continue;
          await db`
            INSERT INTO couleurs_participants (session, nom, prenom)
            VALUES (${jeu}, ${nom}, ${txt(p.prenom, 60)})
          `;
          added++;
        }
        res.status(200).json({ added });
        return;
      }

      if(action === "admin_saisir"){
        // Résultat d'un questionnaire papier saisi par l'animatrice
        const s = Array.isArray(body.s) ? body.s.map(Number) : null;
        if(!isUuid(body.id) || !scoresOk(s)){ res.status(400).json({ error: "Scores invalides (total 20)." }); return; }
        const rows = await db`
          UPDATE couleurs_participants SET s = ${s}, claimed_at = COALESCE(claimed_at, now())
          WHERE id = ${body.id} AND session = ${jeu} RETURNING id
        `;
        if(!rows.length){ res.status(404).json({ error: "Participant introuvable." }); return; }
        res.status(200).json({ ok: true });
        return;
      }

      if(action === "admin_supprimer" || action === "admin_liberer"){
        if(!isUuid(body.id)){ res.status(400).json({ error: "Identifiant invalide." }); return; }
        if(action === "admin_supprimer"){
          await db`DELETE FROM couleurs_participants WHERE id = ${body.id} AND session = ${jeu}`;
        } else {
          await db`
            UPDATE couleurs_participants SET claimed_at = NULL, s = NULL, token = gen_random_uuid()
            WHERE id = ${body.id} AND session = ${jeu}
          `;
        }
        res.status(200).json({ ok: true });
        return;
      }

      res.status(400).json({ error: "Action inconnue." });
      return;
    }

    // ---------- Participants ----------
    if(action === "liste"){
      const rows = await db`
        SELECT id, nom, prenom, claimed_at IS NOT NULL AS pris
        FROM couleurs_participants WHERE session = ${jeu} ORDER BY nom, prenom
      `;
      const g = await groupe(db, jeu);
      res.status(200).json({ participants: rows, nom: g ? g.nom : null, ferme: ferme(g) });
      return;
    }

    if(action === "inscrire"){
      // Inscription libre : le participant tape son nom (reprend la ligne s'il était déjà dans la liste)
      const nom = txt(body.nom, 60), prenom = txt(body.prenom, 60);
      if(!nom || !prenom){ res.status(400).json({ error: "Nom et prénom obligatoires." }); return; }
      const g = await groupe(db, jeu);
      if(!g){ res.status(404).json({ error: "Groupe inconnu." }); return; }
      if(ferme(g)){ res.status(423).json({ error: "Ce groupe est clôturé." }); return; }
      const existe = await db`
        SELECT id, claimed_at FROM couleurs_participants
        WHERE session = ${jeu} AND lower(nom) = lower(${nom}) AND lower(prenom) = lower(${prenom})
        ORDER BY claimed_at NULLS FIRST LIMIT 1
      `;
      if(existe.length && existe[0].claimed_at){ res.status(409).json({ error: "Ce nom est déjà utilisé sur un autre téléphone." }); return; }
      const rows = existe.length
        ? await db`UPDATE couleurs_participants SET claimed_at = now(), token = gen_random_uuid()
                   WHERE id = ${existe[0].id} AND claimed_at IS NULL RETURNING id, token`
        : await db`INSERT INTO couleurs_participants (session, nom, prenom, claimed_at)
                   VALUES (${jeu}, ${nom}, ${prenom}, now()) RETURNING id, token`;
      if(!rows.length){ res.status(409).json({ error: "Ce nom est déjà utilisé sur un autre téléphone." }); return; }
      res.status(200).json(rows[0]);
      return;
    }

    if(action === "prendre"){
      if(!isUuid(body.id)){ res.status(400).json({ error: "Identifiant invalide." }); return; }
      if(ferme(await groupe(db, jeu))){ res.status(423).json({ error: "Ce groupe est clôturé." }); return; }
      const rows = await db`
        UPDATE couleurs_participants SET claimed_at = now(), token = gen_random_uuid()
        WHERE id = ${body.id} AND session = ${jeu} AND claimed_at IS NULL
        RETURNING token
      `;
      if(!rows.length){ res.status(409).json({ error: "Ce nom a déjà été choisi." }); return; }
      res.status(200).json(rows[0]);
      return;
    }

    const me = await moi(db, body.id, body.token);
    if(!me){ res.status(403).json({ error: "Accès refusé." }); return; }

    const g = await groupe(db, me.session);
    if((action === "enregistrer" || action === "voter") && ferme(g)){
      res.status(423).json({ error: "Ce groupe est clôturé." }); return;
    }
    if(action === "voter" && !(g && g.votes_ouverts)){
      res.status(409).json({ error: "Les votes ne sont pas encore ouverts." }); return;
    }

    if(action === "enregistrer"){
      const s = Array.isArray(body.s) ? body.s.map(Number) : null;
      if(!scoresOk(s)){ res.status(400).json({ error: "Scores invalides." }); return; }
      await db`UPDATE couleurs_participants SET s = ${s} WHERE id = ${me.id}`;
      res.status(200).json({ ok: true });
      return;
    }

    if(action === "membres"){
      const rows = await db`
        SELECT o.id, o.nom, o.prenom, v.color AS mon_vote, v.color2 AS mon_vote2
        FROM couleurs_participants o
        LEFT JOIN couleurs_votes v ON v.voter = ${me.id} AND v.target = o.id
        WHERE o.session = ${me.session}
        ORDER BY o.nom, o.prenom
      `;
      const passes = new Set((await db`SELECT target FROM couleurs_passes WHERE voter = ${me.id}`).map(r => r.target));
      const sel = selection(me.id, rows, passes);
      res.status(200).json({ votes_ouverts: !!(g && g.votes_ouverts) && !ferme(g), quota: QUOTA,
        membres: rows.filter(r => r.id !== me.id).map(r => ({ id: r.id, nom: nomAffiche(r), mon_vote: r.mon_vote, mon_vote2: r.mon_vote2, propose: sel.has(r.id) })) });
      return;
    }

    if(action === "passer"){
      if(!isUuid(body.target) || body.target === me.id){ res.status(400).json({ error: "Collègue invalide." }); return; }
      await db`INSERT INTO couleurs_passes (voter, target) VALUES (${me.id}, ${body.target}) ON CONFLICT DO NOTHING`;
      await db`DELETE FROM couleurs_votes WHERE voter = ${me.id} AND target = ${body.target}`;
      res.status(200).json({ ok: true });
      return;
    }

    if(action === "voter"){
      // Divinité choisie : color = sa (première) couleur, color2 = sa seconde couleur si divinité double
      const color = Number(body.color);
      const color2 = body.color2 === null || body.color2 === undefined ? null : Number(body.color2);
      const ok2 = color2 === null || (Number.isInteger(color2) && color2 >= 0 && color2 <= 3 && color2 !== color);
      if(!isUuid(body.target) || !Number.isInteger(color) || color < 0 || color > 3 || !ok2){
        res.status(400).json({ error: "Vote invalide." }); return;
      }
      const t = await db`
        SELECT id FROM couleurs_participants
        WHERE id = ${body.target} AND session = ${me.session} AND id <> ${me.id}
      `;
      if(!t.length){ res.status(403).json({ error: "Vote refusé." }); return; }
      await db`
        INSERT INTO couleurs_votes (voter, target, color, color2) VALUES (${me.id}, ${body.target}, ${color}, ${color2})
        ON CONFLICT (voter, target) DO UPDATE SET color = EXCLUDED.color, color2 = EXCLUDED.color2, created_at = now()
      `;
      res.status(200).json({ ok: true });
      return;
    }

    if(action === "resultat"){
      // Chaque vote désigne une divinité : simple = 2 points sur sa couleur, double = 1 point sur chacune
      const recus = [0, 0, 0, 0];
      const votes = await db`SELECT color, color2 FROM couleurs_votes WHERE target = ${me.id}`;
      votes.forEach(v => { if(v.color2 === null) recus[v.color] += 2; else { recus[v.color] += 1; recus[v.color2] += 1; } });
      let proche = null, oppose = null;
      if(me.s){
        const autres = await db`
          SELECT nom, prenom, s FROM couleurs_participants
          WHERE session = ${me.session} AND id <> ${me.id} AND s IS NOT NULL
        `;
        const mine = me.s.map(Number);
        for(const o of autres){
          const s = o.s.map(Number), sim = similarite(mine, s), item = { nom: nomAffiche(o), s, sim };
          if(!proche || sim > proche.sim) proche = item;
          if(!oppose || sim < oppose.sim) oppose = item;
        }
      }
      res.status(200).json({ recus, votants: votes.length, proche, oppose });
      return;
    }

    res.status(400).json({ error: "Action inconnue." });
  } catch(err) {
    console.error("Erreur /api/couleurs:", err);
    res.status(500).json({ error: "Service momentanément indisponible." });
  }
};
