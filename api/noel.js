// POST /api/noel — Secret Santa de la famille (noel/index.html).
// Enregistre seulement QUI a ouvert son lien personnel, jamais qui il a tiré :
// le tirage reste chiffré dans la page, le serveur ne le connaît pas.
// Même base Neon (DATABASE_URL) que le reste du projet, table noel_vus.
//
// Corps JSON :
//   { action: "vu", code }   — appelé par la page quand un lien personnel s'ouvre
//   { action: "suivi" }      — liste des prénoms qui ont ouvert leur lien (page /noel/#suivi)
const crypto = require("crypto");
const { neon } = require("@neondatabase/serverless");

// sha256 du code de chaque lien personnel -> prénom (les codes eux-mêmes ne sont pas dans le dépôt)
const CODES = {
  "1255b5ee80e417d4682e2217eb7e576268eaa4e9d6a38f667f70e94016aa3136": "Michèle",
  "779fbf54271ad68980cd5060c53fc6062f5a46b9398b268bc46ff6336d39a316": "Djamel",
  "2a5f316454101188bdd67a811c512baa8ef11d462e1fd106294ad7a52189bde0": "Vali",
  "d4671a5305e422363b07a7125e8eb219eaaba028e16be65bf3e7fe413c0975ff": "Morgane",
  "c2fbb98f8193406da57b979c7d37df86ce2f64320e16f0c98f20242363df81dd": "Ben",
  "dc46907674e39050c7bfa457f200622de3e0061213edc30a48604035acf5785f": "Leila"
};
const NOMS = Object.values(CODES);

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
  await sql()`
    CREATE TABLE IF NOT EXISTS noel_vus (
      nom TEXT PRIMARY KEY,
      premier TIMESTAMPTZ NOT NULL DEFAULT now(),
      dernier TIMESTAMPTZ NOT NULL DEFAULT now()
    );
  `;
  schemaReady = true;
}

module.exports = async function handler(req, res){
  res.setHeader("Cache-Control", "no-store");
  if(req.method !== "POST"){ res.status(405).json({ error: "Méthode non autorisée." }); return; }
  const body = req.body || {};
  try {
    await ensureSchema();
    const db = sql();

    if(body.action === "vu"){
      const code = typeof body.code === "string" ? body.code.trim().toLowerCase().slice(0, 20) : "";
      const nom = CODES[crypto.createHash("sha256").update(code).digest("hex")];
      if(!nom){ res.status(404).json({ error: "Lien inconnu." }); return; }
      await db`
        INSERT INTO noel_vus (nom) VALUES (${nom})
        ON CONFLICT (nom) DO UPDATE SET dernier = now();
      `;
      res.status(200).json({ ok: true });
      return;
    }

    if(body.action === "suivi"){
      const rows = await db`SELECT nom, premier FROM noel_vus;`;
      const vus = {};
      for(const r of rows) vus[r.nom] = r.premier;
      res.status(200).json({ participants: NOMS.map(n => ({ nom: n, vu: vus[n] || null })) });
      return;
    }

    res.status(400).json({ error: "Action inconnue." });
  } catch(err){
    console.error("noel:", err);
    res.status(500).json({ error: "Erreur serveur." });
  }
};
