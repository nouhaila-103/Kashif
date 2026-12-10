import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';
import { call_llm } from './llm_provider.ts';
import { runDeterministicGuardrail, mergeVerdicts } from './guardrail.ts';
import { maskPII } from './masking.ts';
import { RedFlag, ScamShieldResponse, Verdict } from './types.ts';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const rootDir = path.resolve(__dirname, '..');
const patternsPath = path.join(rootDir, 'knowledge', 'scam_patterns.json');

function localized(lang: 'fr' | 'ar' | 'en', fr: string, ar: string, en: string): string {
  return lang === 'ar' ? ar : lang === 'en' ? en : fr;
}


function inspectUrl(text: string, lang: 'fr' | 'ar' | 'en') {
  const match = text.match(/(?:https?:\/\/|www\.)[^\s<>"']+/i);
  if (!match) return { knownIamLink: false, highRisk: false, flags: [] as RedFlag[] };
  const rawUrl = match[0].replace(/[),.;!?]+$/, '');
  let parsed: URL;
  try { parsed = new URL(rawUrl.startsWith('www.') ? 'https://' + rawUrl : rawUrl); }
  catch { return { knownIamLink: false, highRisk: false, flags: [] as RedFlag[] }; }
  const hostname = parsed.hostname.toLowerCase().replace(/\.$/, '');
  const exactIam = hostname === 'iam.ma' || hostname === 'www.iam.ma';
  const urlLower = rawUrl.toLowerCase();
  const urlOnly = text.trim().replace(/[),.;!?]+$/, '') === rawUrl;
  const flags: RedFlag[] = [];
  const add = (flag: string, quote: string) => flags.push({ flag, quote_from_message: quote });
  const isHttp = parsed.protocol === 'http:';
  const imitatesIam = hostname.includes('iam') && !exactIam;
  const trapMatch = urlLower.match(/(?:cadeau|cadeaux|gratuit|free|gift|bonus)/i);
  const loginMatch = rawUrl.match(/\/(?:login|connexion|signin|sign-in)(?:[/?#]|$)/i);
  if (isHttp) add(
    localized(lang, 'Lien non chiffr\u00e9 utilisant HTTP', '\u0631\u0627\u0628\u0637 \u063a\u064a\u0631 \u0645\u0634\u0641\u0631 \u064a\u0633\u062a\u062e\u062f\u0645 HTTP', 'Unencrypted link using HTTP'),
    rawUrl.slice(0, rawUrl.indexOf('//') + 2));
  if (imitatesIam) add(
    localized(lang, 'Le domaine imite la marque IAM sans \u00eatre son domaine officiel', '\u0627\u0644\u0646\u0637\u0627\u0642 \u064a\u0646\u062a\u062d\u0644 \u0639\u0644\u0627\u0645\u0629 IAM \u0648\u0644\u064a\u0633 \u0646\u0637\u0627\u0642\u0647\u0627 \u0627\u0644\u0631\u0633\u0645\u064a', 'The domain imitates IAM but is not its official domain'), hostname);
  if (trapMatch) add(
    localized(lang, 'Le lien contient des mots pi\u00e8ges li\u00e9s \u00e0 un cadeau gratuit', '\u064a\u062d\u062a\u0648\u064a \u0627\u0644\u0631\u0627\u0628\u0637 \u0639\u0644\u0649 \u0643\u0644\u0645\u0627\u062a \u0627\u0633\u062a\u062f\u0631\u0627\u062c \u062a\u0631\u062a\u0628\u0637 \u0628\u0647\u062f\u064a\u0629 \u0645\u062c\u0627\u0646\u064a\u0629', 'The link contains giveaway bait words'), trapMatch[0]);
  if (loginMatch) add(
    localized(lang, 'Le lien m\u00e8ne \u00e0 une page de connexion', '\u064a\u0624\u062f\u064a \u0627\u0644\u0631\u0627\u0628\u0637 \u0625\u0644\u0649 \u0635\u0641\u062d\u0629 \u062a\u0633\u062c\u064a\u0644 \u0627\u0644\u062f\u062e\u0648\u0644', 'The link leads to a login page'), loginMatch[0]);
  const knownIamLink = urlOnly && exactIam && parsed.protocol === 'https:' && flags.length === 0;
  const highRisk = (imitatesIam && (!!trapMatch || !!loginMatch)) || (isHttp && !!trapMatch && !!loginMatch);
  return { knownIamLink, highRisk, flags };
}

function findOriginalQuote(text: string, candidates: string[]): string {
  for (const candidate of candidates) {
    const index = text.toLowerCase().indexOf(candidate.toLowerCase());
    if (index >= 0) return text.slice(index, index + candidate.length);
  }
  return text.match(/(?:https?:\/\/|www\.)\S+/i)?.[0] ?? '';
}

interface ScamPattern {
  id: string;
  name: string;
  name_fr: string;
  name_ar: string;
  severity: string;
  target: string;
  keywords: string[];
  description: string;
  advice: string;
  report_to: string;
}

let loadedPatterns: ScamPattern[] = [];
try {
  if (fs.existsSync(patternsPath)) {
    loadedPatterns = JSON.parse(fs.readFileSync(patternsPath, 'utf-8'));
  }
} catch (e) {
  console.warn('Failed to load scam patterns:', e);
}

function retrieveRelevantPatterns(text: string): ScamPattern[] {
  const normalized = text.toLowerCase();
  const scored = loadedPatterns.map((p) => {
    let score = 0;
    for (const kw of p.keywords) {
      if (normalized.includes(kw.toLowerCase())) {
        score += 2;
      }
    }
    return { pattern: p, score };
  });

  scored.sort((a, b) => b.score - a.score);
  // Return top 5 or all matches with score > 0
  const matched = scored.filter((s) => s.score > 0).map((s) => s.pattern);
  return matched.length > 0 ? matched.slice(0, 5) : loadedPatterns.slice(0, 4);
}

export async function transcribeScreenshot(
  imageBase64: string,
  mimeType = 'image/png'
): Promise<{
  sender?: string;
  channel?: string;
  links?: string[];
  raw_text: string;
  provider: string;
  model: string;
  latency_ms: number;
}> {
  const prompt = `You are a forensic OCR and message transcriber for Kashif, a cybersecurity tool.
Examine this screenshot (SMS, WhatsApp, Instagram, Telegram, Email, or Web DM).
Transcribe the content VERBATIM without correcting typos or dialect spelling.
Detect:
1. Sender name or phone number shown (if any).
2. App / channel (e.g. WhatsApp, SMS, Instagram, Email, Browser).
3. Any URLs or links visible in the message.
4. The exact verbatim text content of the message.

Output valid JSON with the exact structure:
{
  "sender": "string or null",
  "channel": "string or null",
  "links": ["string"],
  "raw_text": "string verbatim transcription"
}`;

  const cleanBase64 = imageBase64.replace(/^data:image\/\w+;base64,/, '');

  const res = await call_llm({
    messages: [
      {
        role: 'user',
        content: prompt,
      },
    ],
    images: [{ mimeType, base64Data: cleanBase64 }],
    jsonSchema: true,
    temperature: 0.1,
  });

  const parsed = res.parsedJson || {};
  return {
    sender: parsed.sender || undefined,
    channel: parsed.channel || undefined,
    links: Array.isArray(parsed.links) ? parsed.links : [],
    raw_text: parsed.raw_text || res.content || '',
    provider: res.provider_used,
    model: res.model_used,
    latency_ms: res.latency_ms,
  };
}

export async function analyzeScamRisk(params: {
  text: string;
  imageBase64?: string;
  imageMimeType?: string;
  personalExposureCategories?: string[];
  userLanguage?: 'fr' | 'ar' | 'en';
}): Promise<ScamShieldResponse> {
  const startTime = performance.now();
  let workingText = params.text.trim();
  let transcriptionData: any = undefined;
  let ocrLatency = 0;

  // 1. If an image is provided, transcribe first via vision LLM
  if (params.imageBase64 && params.imageBase64.length > 50) {
    try {
      const transcription = await transcribeScreenshot(params.imageBase64, params.imageMimeType || 'image/png');
      transcriptionData = {
        sender: transcription.sender,
        channel: transcription.channel,
        links: transcription.links,
        raw_text: transcription.raw_text,
      };
      ocrLatency = transcription.latency_ms;
      if (!workingText && transcription.raw_text) {
        workingText = transcription.raw_text;
      } else if (transcription.raw_text && !workingText.includes(transcription.raw_text.substring(0, 20))) {
        // Append transcription if user added some notes
        workingText = `${workingText}\n\n[Transcribed message]: ${transcription.raw_text}`;
      }
    } catch (ocrErr) {
      console.warn('OCR transcription failed, falling back to provided text:', ocrErr);
    }
  }

  if (!workingText) {
    throw new Error('Please provide text or an image containing text to analyze.');
  }

  // 2. Parallel Guardrail execution (deterministic keyword & pattern rules)
  const userLanguage = params.userLanguage || 'fr';
  const langName = userLanguage === 'ar' ? 'Arabic' : userLanguage === 'en' ? 'English' : 'French';
  const guardrailResult = runDeterministicGuardrail(workingText, userLanguage);

  // 3. Grounding Context retrieval from scam_patterns.json
  const relevantPatterns = retrieveRelevantPatterns(workingText);
  const patternsContext = relevantPatterns
    .map(
      (p) =>
        `- Pattern ID [${p.id}]: ${p.name} (FR: ${p.name_fr}). Typical targets: ${p.target}. Description: ${p.description}. Recommended action: ${p.advice}. Report to: ${p.report_to}`
    )
    .join('\n');

  // Personalization risk check context
  const personalCategories = params.personalExposureCategories || [];
  const personalizationContext =
    personalCategories.length > 0
      ? `\nSESSION EXPOSURE CONTEXT:\nThe current user has previously exposed the following information categories online: [${personalCategories.join(
          ', '
        )}].\nAssess whether the analyzed message specifically exploits any of these categories (e.g. mentions their workplace, city, family, schedule). If so, set personalization_risk.detected = true with explanation.`
      : '';

  const systemPrompt = `You are Kashif (كاشف) Scam Shield, an expert cyber defense AI specializing in detecting social engineering, SMS phishing (smishing), email phishing, OTP theft, and financial fraud, specifically in Morocco and North Africa (covering Moroccan Darija in Arabic & Latin script, standard Arabic, French, and English).

Write every user-facing result entirely in ${langName}, regardless of the language of the analyzed message. This applies to confidence_reason, red flag descriptions, explanation, advice, reporting contacts, and personalization risk reason. Keep quote_from_message excerpts verbatim in their original language.

STRICT VERDICT RULES:
- "scam": High likelihood of deception, fraud, theft, phishing, or social engineering.
- "suspicious": Contains unverified links, urgency, unusual requests, or vague pretexts requiring caution.
- "safe": Normal, benign communication, and requires positive evidence of legitimacy. For any URL, never call it safe only because HTTPS is used or no risk pattern was found. A URL may be safe only when there is concrete positive evidence that its exact domain belongs to a recognized official organization; otherwise mark it suspicious.
- Never open, visit, browse, resolve, fetch, or otherwise access any analyzed URL. Evaluate URL text only.

FEW-SHOT EXAMPLES:
1. "مبروك ربحتي 10000 درهم. عطينا الكود باش نصيفطوها ليك" -> verdict: "scam", red_flags: [{"flag": "Prize lure combined with request for SMS confirmation code", "quote_from_message": "عطينا الكود"}]
2. "Tu as gagné 1000dh, entre ton CIN" -> verdict: "scam", red_flags: [{"flag": "Prize lure requiring National Identity Card (CIN)", "quote_from_message": "entre ton CIN"}]
3. "Votre code de vérification est 483920. Ne le communiquez à personne." -> verdict: "safe", red_flags: []
4. "Salut, t'es dispo demain pour le café ?" -> verdict: "safe", red_flags: []
5. "Votre colis est bloqué, payez 15 DH: bit.ly/xxx" -> verdict: "scam", red_flags: [{"flag": "Fake delivery fee demand via shortened link", "quote_from_message": "payez 15 DH: bit.ly/xxx"}]

GROUNDING KNOWLEDGE BASE (Use as context, evaluate the specific message):
${patternsContext}
${personalizationContext}

OUTPUT FORMAT:
Return ONLY valid JSON matching this schema:
{
  "verdict": "safe" | "suspicious" | "scam",
  "confidence": number between 0.00 and 1.00 (evaluate objectively, do NOT give static or round numbers),
  "confidence_reason": "string in ${langName} explaining how confidence was computed",
  "matched_patterns": ["string ids of matched patterns, or empty"],
  "link_legitimacy_verified": boolean,
  "link_legitimacy_evidence": "string in ${langName} with concrete positive evidence, or empty",
  "red_flags": [
    {
      "flag": "string in ${langName} describing the red flag",
      "quote_from_message": "exact verbatim excerpt from message"
    }
  ],
  "explanation": "2-3 clear sentences in ${langName}",
  "what_to_do": ["3 concrete action steps written in ${langName}"],
  "report_to": ["Specific organizations to report this to, written in ${langName}"],
  "personalization_risk": {
    "detected": boolean,
    "reason": "string in ${langName} explaining connection to exposed data, or empty"
  }
}`;

  let llmResult: any = null;
  let isBasicCheck = false;
  let providerUsed = 'guardrail_fallback';
  let modelUsed = 'rule_engine';
  let totalLatency = 0;
  let fallbackUsed = false;
  let fallbackChain: string[] = [];

  try {
    const response = await call_llm({
      messages: [
        { role: 'system', content: systemPrompt },
        {
          role: 'user',
          content: `Analyze this message for social engineering / scam risk:\n\n"""\n${workingText}\n"""`,
        },
      ],
      jsonSchema: true,
      temperature: 0.1,
    });

    llmResult = response.parsedJson;
    providerUsed = response.provider_used;
    modelUsed = response.model_used;
    totalLatency = Math.round(performance.now() - startTime);
    fallbackUsed = response.fallback_used;
    fallbackChain = response.fallback_chain;
  } catch (llmErr) {
    console.warn('[ScamShield] All LLM providers failed. Falling back to deterministic guardrail alone.', llmErr);
    isBasicCheck = true;
    totalLatency = Math.round(performance.now() - startTime);
  }

  // 4. Merge LLM verdict and Guardrail verdict
  let llmVerdict: Verdict = 'safe';
  let confidence = 0.5;
  let confidenceReason = localized(userLanguage, 'Confiance calculée à partir des règles déterministes.', 'تم احتساب مستوى الثقة باستخدام القواعد المحددة.', 'Confidence calculated from deterministic rules.');
  let matchedPatterns: string[] = [];
  let redFlags: RedFlag[] = [];
  let explanation = '';
  let whatToDo: string[] = [];
  let reportTo: string[] = [];
  let personalizationRisk = { detected: false, reason: '' };

  if (llmResult && !isBasicCheck) {
    llmVerdict = (llmResult.verdict || 'suspicious').toLowerCase() as Verdict;
    if (!['safe', 'suspicious', 'scam'].includes(llmVerdict)) {
      llmVerdict = 'suspicious';
    }
    confidence = typeof llmResult.confidence === 'number' ? Math.min(Math.max(llmResult.confidence, 0.05), 0.99) : 0.85;
    confidenceReason = llmResult.confidence_reason || localized(userLanguage, 'Évalué à partir des règles et d’une analyse sémantique du risque.', 'تم التقييم بالاستناد إلى القواعد والتحليل الدلالي للمخاطر.', 'Evaluated using rule grounding and semantic risk analysis.');
    matchedPatterns = Array.isArray(llmResult.matched_patterns) ? llmResult.matched_patterns : [];
    redFlags = Array.isArray(llmResult.red_flags) ? llmResult.red_flags : [];
    explanation = llmResult.explanation || '';
    whatToDo = Array.isArray(llmResult.what_to_do) ? llmResult.what_to_do : [];
    reportTo = Array.isArray(llmResult.report_to) ? llmResult.report_to : [];
    if (llmResult.personalization_risk) {
      personalizationRisk = llmResult.personalization_risk;
    }
  } else {
    // Basic check when AI is unavailable
    llmVerdict = guardrailResult.verdict;
    confidence = guardrailResult.forced ? 0.92 : guardrailResult.verdict === 'safe' ? 0.6 : 0.78;
    confidenceReason = localized(userLanguage, 'Vérification de base : IA indisponible. Résultat calculé avec les règles de sécurité.', 'فحص أساسي: الذكاء الاصطناعي غير متاح. تم احتساب النتيجة بقواعد الأمان.', 'Basic check: AI unavailable. Result calculated using security rules.');
    explanation = guardrailResult.verdict === 'scam'
      ? localized(userLanguage, 'Ce message présente des signes connus d’ingénierie sociale, comme une demande de code ou de faux frais.', 'تظهر في هذه الرسالة مؤشرات معروفة للاحتيال مثل طلب رمز أو رسوم وهمية.', 'This message shows known signs of social engineering, such as a code request or fake fee.')
      : guardrailResult.verdict === 'suspicious'
      ? localized(userLanguage, 'Ce message contient des signes qui appellent à la prudence, comme un lien non vérifié ou une formulation pressante.', 'تحتوي هذه الرسالة على مؤشرات تستدعي الحذر، مثل رابط غير متحقق أو صياغة مستعجلة.', 'This message contains signs that call for caution, such as an unverified link or urgent wording.')
      : localized(userLanguage, 'Le filtre de base n’a relevé aucun signe suspect évident. Cela ne suffit pas à confirmer un lien.', 'لم يرصد الفحص الأساسي مؤشرات واضحة للاشتباه. ولا يكفي ذلك لتأكيد موثوقية الرابط.', 'The basic filter found no clear warning signs. That alone does not verify a link.');
    whatToDo = [
      localized(userLanguage, 'Ne partagez jamais un code SMS, un mot de passe ou des identifiants bancaires.', 'لا تشارك رمزا تلقيته عبر الرسائل أو كلمة مرور أو بياناتك المصرفية.', 'Never share an SMS code, password, or banking credentials.'),
      localized(userLanguage, 'Ne cliquez pas sur un lien raccourci ou suspect.', 'لا تنقر على رابط مختصر أو مشبوه.', 'Do not click shortened or suspicious links.'),
      localized(userLanguage, 'Vérifiez l’adresse depuis le site ou l’application officielle.', 'تحقق من العنوان عبر الموقع أو التطبيق الرسمي.', 'Verify the address through the official site or app.'),
    ];
    reportTo = [
      localized(userLanguage, 'Brigade de lutte contre la cybercriminalité de la DGSN', 'فرقة مكافحة الجرائم الإلكترونية التابعة للأمن الوطني', 'DGSN Cybercrime Unit'),
      localized(userLanguage, 'Service client vérifié de votre opérateur ou de votre banque', 'خدمة العملاء الموثوقة لدى شركة الاتصالات أو البنك', 'Verified customer service of your carrier or bank'),
    ];
  }

  const urlAssessment = inspectUrl(workingText, userLanguage);
  const hasAnalyzedUrl = /(?:https?:\/\/|www\.)\S+/i.test(workingText);
  const hasPositiveLinkEvidence = llmResult?.link_legitimacy_verified === true
    && typeof llmResult?.link_legitimacy_evidence === 'string'
    && llmResult.link_legitimacy_evidence.trim().length >= 12;
  let knownLinkNoSignal = false;
  if (urlAssessment.highRisk) {
    llmVerdict = 'scam';
    confidence = 0.99;
    redFlags.push(...urlAssessment.flags);
    explanation = localized(userLanguage, 'Ce lien pr\u00e9sente plusieurs signaux de risque \u00e9lev\u00e9s : domaine imitant une marque, mots de cadeau et page de connexion. Ne l\u2019ouvrez pas et ne saisissez aucune information.', '\u064a\u062a\u0636\u0645\u0646 \u0647\u0630\u0627 \u0627\u0644\u0631\u0627\u0628\u0637 \u0639\u062f\u0629 \u0625\u0634\u0627\u0631\u0627\u062a \u062e\u0637\u0631 \u0645\u0631\u062a\u0641\u0639\u0629: \u0646\u0637\u0627\u0642 \u064a\u0646\u062a\u062d\u0644 \u0639\u0644\u0627\u0645\u0629\u060c \u0643\u0644\u0645\u0627\u062a \u0647\u062f\u064a\u0629 \u0648\u0635\u0641\u062d\u0629 \u062a\u0633\u062c\u064a\u0644 \u0627\u0644\u062f\u062e\u0648\u0644. \u0644\u0627 \u062a\u0641\u062a\u062d\u0647 \u0648\u0644\u0627 \u062a\u062f\u062e\u0644 \u0623\u064a \u0645\u0639\u0644\u0648\u0645\u0627\u062a.', 'This link has several high-risk signals: an impersonating domain, giveaway bait words, and a login page. Do not open it or enter any information.');
    whatToDo = [localized(userLanguage, 'Ne visitez pas ce lien et ne saisissez aucun identifiant.', '\u0644\u0627 \u062a\u0632\u0631 \u0647\u0630\u0627 \u0627\u0644\u0631\u0627\u0628\u0637 \u0648\u0644\u0627 \u062a\u062f\u062e\u0644 \u0623\u064a \u0628\u064a\u0627\u0646\u0627\u062a \u062f\u062e\u0648\u0644.', 'Do not visit this link or enter credentials.'), localized(userLanguage, 'Signalez le QR code ou le message qui le contient.', '\u0623\u0628\u0644\u063a \u0639\u0646 \u0631\u0645\u0632 QR \u0623\u0648 \u0627\u0644\u0631\u0633\u0627\u0644\u0629 \u0627\u0644\u062a\u064a \u062a\u062d\u062a\u0648\u064a\u0647.', 'Report the QR code or the message containing it.')];
  } else if (urlAssessment.knownIamLink) {
    knownLinkNoSignal = true;
    llmVerdict = 'safe';
    redFlags = [];
    explanation = localized(userLanguage, 'Aucun signal connu d\u00e9tect\u00e9 sur le domaine exact www.iam.ma. Cela ne garantit pas l\u2019absence de risque.', '\u0644\u0645 \u064a\u064f\u0643\u062a\u0634\u0641 \u0623\u064a \u0625\u0634\u0627\u0631\u0629 \u0645\u0639\u0631\u0648\u0641\u0629 \u0641\u064a \u0627\u0644\u0646\u0637\u0627\u0642 \u0627\u0644\u062f\u0642\u064a\u0642 www.iam.ma. \u0648\u0644\u0627 \u064a\u0636\u0645\u0646 \u0630\u0644\u0643 \u063a\u064a\u0627\u0628 \u0627\u0644\u0645\u062e\u0627\u0637\u0631.', 'No known signal was detected on the exact www.iam.ma domain. This does not guarantee the absence of risk.');
    whatToDo = [localized(userLanguage, 'V\u00e9rifiez l\u2019adresse avant de communiquer des informations personnelles.', '\u062a\u062d\u0642\u0642 \u0645\u0646 \u0627\u0644\u0639\u0646\u0648\u0627\u0646 \u0642\u0628\u0644 \u0645\u0634\u0627\u0631\u0643\u0629 \u0628\u064a\u0627\u0646\u0627\u062a \u0634\u062e\u0635\u064a\u0629.', 'Verify the address before sharing personal information.')];
  } else if (hasAnalyzedUrl && llmVerdict === 'safe' && !hasPositiveLinkEvidence) {
    llmVerdict = 'suspicious';
    confidence = Math.max(confidence, 0.65);
    confidenceReason = localized(userLanguage, 'Le lien n\u0027a pas pu \u00eatre confirm\u00e9 \u00e0 partir des \u00e9l\u00e9ments disponibles.', '\u0644\u0645 \u064a\u062a\u0633\u0646 \u062a\u0623\u0643\u064a\u062f \u0645\u0648\u062b\u0648\u0642\u064a\u0629 \u0627\u0644\u0631\u0627\u0628\u0637 \u0645\u0646 \u0627\u0644\u0645\u0639\u0644\u0648\u0645\u0627\u062a \u0627\u0644\u0645\u062a\u0627\u062d\u0629.', 'The link could not be verified from the available information.');
    explanation = localized(userLanguage, 'Aucun signal \u00e9vident n\u0027a \u00e9t\u00e9 trouv\u00e9, mais cela ne confirme pas la l\u00e9gitimit\u00e9 du lien. V\u00e9rifiez le domaine depuis une source officielle avant de l\u0027utiliser.', '\u0644\u0645 \u062a\u0638\u0647\u0631 \u0645\u0624\u0634\u0631\u0627\u062a \u062a\u062d\u0630\u064a\u0631 \u0648\u0627\u0636\u062d\u0629\u060c \u0644\u0643\u0646 \u0630\u0644\u0643 \u0644\u0627 \u064a\u062b\u0628\u062a \u0645\u0648\u062b\u0648\u0642\u064a\u0629 \u0627\u0644\u0631\u0627\u0628\u0637. \u062a\u062d\u0642\u0642 \u0645\u0646 \u0627\u0644\u0646\u0637\u0627\u0642 \u0639\u0628\u0631 \u0645\u0635\u062f\u0631 \u0631\u0633\u0645\u064a \u0642\u0628\u0644 \u0627\u0633\u062a\u062e\u062f\u0627\u0645\u0647.', 'No clear warning signs were found, but the link\u0027s legitimacy is not established. Verify the domain through an official source before using it.');
    whatToDo = [
      localized(userLanguage, 'Ne saisissez aucune donn\u00e9e personnelle via ce lien tant que son domaine n\u0027est pas confirm\u00e9.', '\u0644\u0627 \u062a\u064f\u062f\u062e\u0644 \u0623\u064a \u0628\u064a\u0627\u0646\u0627\u062a \u0634\u062e\u0635\u064a\u0629 \u0639\u0628\u0631 \u0647\u0630\u0627 \u0627\u0644\u0631\u0627\u0628\u0637 \u0642\u0628\u0644 \u0627\u0644\u062a\u062d\u0642\u0642 \u0645\u0646 \u0646\u0637\u0627\u0642\u0647.', 'Do not enter personal information through this link until its domain is verified.'),
      localized(userLanguage, 'V\u00e9rifiez l\u0027adresse en passant par le site ou l\u0027application officielle, sans utiliser ce QR code.', '\u062a\u062d\u0642\u0642 \u0645\u0646 \u0627\u0644\u0639\u0646\u0648\u0627\u0646 \u0639\u0628\u0631 \u0627\u0644\u0645\u0648\u0642\u0639 \u0623\u0648 \u0627\u0644\u062a\u0637\u0628\u064a\u0642 \u0627\u0644\u0631\u0633\u0645\u064a \u062f\u0648\u0646 \u0627\u0633\u062a\u062e\u062f\u0627\u0645 \u0631\u0645\u0632 QR \u0647\u0630\u0627.', 'Verify the address through the official site or app without using this QR code.'),
    ];
  }

  // Combine red flags if guardrail found specific keywords not listed in LLM red flags
  if (guardrailResult.triggered_rules.length > 0 && redFlags.length === 0) {
    for (const rule of guardrailResult.triggered_rules) {
      redFlags.push({
        flag: localized(userLanguage, 'Règle de sécurité déclenchée : vérifiez les demandes ou liens suspects.', 'تم تفعيل قاعدة أمان: تحقق من الطلبات أو الروابط المشبوهة.', 'Security rule triggered: check suspicious requests or links.'),
        quote_from_message: findOriginalQuote(workingText, guardrailResult.matched_keywords.slice(0, 3)),
      });
    }
  }

  const { finalVerdict, escalated } = mergeVerdicts(llmVerdict, guardrailResult, workingText);

  // If escalated by guardrail, adjust confidence and add note
  let finalConfidence = confidence;
  if (escalated) {
    finalConfidence = Math.max(confidence, 0.91);
    confidenceReason = `${confidenceReason} ${localized(userLanguage, 'Une règle de sécurité a renforcé le niveau de risque.', 'رفعت قاعدة أمان مستوى المخاطر.', 'A security rule increased the risk level.')}`;
  }

  // Mask PII in returned quotes and explanations
  const sanitizedRedFlags = Array.from(new Map(redFlags.map((rf) => [rf.quote_from_message.trim().toLowerCase() || rf.flag.trim().toLowerCase(), rf])).values()).map((rf) => ({
    flag: rf.flag,
    quote_from_message: maskPII(rf.quote_from_message),
  }));

  const sanitizedExplanation = maskPII(explanation);

  return {
    verdict: finalVerdict,
    llm_verdict: llmVerdict,
    guardrail_verdict: guardrailResult.verdict,
    guardrail_escalated: escalated,
    confidence: Math.round(finalConfidence * 100) / 100,
    known_link_no_signal: knownLinkNoSignal,
    confidence_reason: confidenceReason,
    matched_patterns: matchedPatterns,
    red_flags: sanitizedRedFlags,
    explanation: sanitizedExplanation,
    what_to_do: whatToDo,
    report_to: reportTo,
    transcription: transcriptionData,
    provider_used: providerUsed,
    model_used: modelUsed,
    latency_ms: totalLatency,
    fallback_used: fallbackUsed,
    is_basic_check: isBasicCheck,
    personalization_risk: personalizationRisk.detected ? personalizationRisk : undefined,
    debug_info: {
      raw_llm_json: llmResult,
      guardrail: guardrailResult,
      fallback_chain: fallbackChain,
    },
  };
}
