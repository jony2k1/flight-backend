// Alert wording per app language. The app sends its language with /watch; anything unknown gets English.
const T = {
  en: {
    term: " (Terminal {terminal})",
    cancelledT: "Flight cancelled", cancelled: "{label} has been cancelled.",
    delayNewT: "Flight delayed", delayUpT: "Delay updated", late: "{label} is now {time} late.", lateDep: "{label} is now {time} late — departs {dep}.",
    onTimeT: "Back on time", onTime: "{label} is back on schedule.",
    gateNewT: "Gate posted", gateChgT: "Gate changed", gateNew: "{label}: go to gate {gate}{term}.", gateChg: "{label}: gate {from} → {gate}{term}.",
    boardingT: "Boarding now", gateShort: "gate {gate}",
    testT: "Flownto test alert", test: "Closed-app alerts are working.",
  },
  es: {
    term: " (Terminal {terminal})",
    cancelledT: "Vuelo cancelado", cancelled: "{label} ha sido cancelado.",
    delayNewT: "Vuelo retrasado", delayUpT: "Retraso actualizado", late: "{label} lleva {time} de retraso.", lateDep: "{label} lleva {time} de retraso: sale a las {dep}.",
    onTimeT: "Vuelve a su hora", onTime: "{label} vuelve al horario previsto.",
    gateNewT: "Puerta asignada", gateChgT: "Cambio de puerta", gateNew: "{label}: ve a la puerta {gate}{term}.", gateChg: "{label}: puerta {from} → {gate}{term}.",
    boardingT: "Embarcando", gateShort: "puerta {gate}",
    testT: "Alerta de prueba de Flownto", test: "Las alertas con la app cerrada funcionan.",
  },
  fr: {
    term: " (Terminal {terminal})",
    cancelledT: "Vol annulé", cancelled: "{label} est annulé.",
    delayNewT: "Vol retardé", delayUpT: "Retard mis à jour", late: "{label} a {time} de retard.", lateDep: "{label} a {time} de retard : départ à {dep}.",
    onTimeT: "De nouveau à l'heure", onTime: "{label} est de retour à l'horaire prévu.",
    gateNewT: "Porte annoncée", gateChgT: "Changement de porte", gateNew: "{label} : rendez-vous porte {gate}{term}.", gateChg: "{label} : porte {from} → {gate}{term}.",
    boardingT: "Embarquement", gateShort: "porte {gate}",
    testT: "Alerte test Flownto", test: "Les alertes, app fermée, fonctionnent.",
  },
  pt: {
    term: " (Terminal {terminal})",
    cancelledT: "Voo cancelado", cancelled: "{label} foi cancelado.",
    delayNewT: "Voo atrasado", delayUpT: "Atraso atualizado", late: "{label} está {time} atrasado.", lateDep: "{label} está {time} atrasado: parte às {dep}.",
    onTimeT: "De volta ao horário", onTime: "{label} voltou ao horário previsto.",
    gateNewT: "Portão definido", gateChgT: "Portão alterado", gateNew: "{label}: vá ao portão {gate}{term}.", gateChg: "{label}: portão {from} → {gate}{term}.",
    boardingT: "Embarque agora", gateShort: "portão {gate}",
    testT: "Alerta de teste do Flownto", test: "Os alertas com o app fechado funcionam.",
  },
  zh: {
    term: "（{terminal} 号航站楼）",
    cancelledT: "航班取消", cancelled: "{label} 已取消。",
    delayNewT: "航班延误", delayUpT: "延误时间更新", late: "{label} 现延误 {time}。", lateDep: "{label} 现延误 {time}，预计 {dep} 起飞。",
    onTimeT: "恢复准点", onTime: "{label} 已恢复原计划。",
    gateNewT: "登机口公布", gateChgT: "登机口变更", gateNew: "{label}：请前往 {gate} 号登机口{term}。", gateChg: "{label}：登机口 {from} → {gate}{term}。",
    boardingT: "开始登机", gateShort: "{gate} 号登机口",
    testT: "Flownto 测试提醒", test: "应用关闭时的提醒工作正常。",
  },
  ar: {
    term: " (المبنى {terminal})",
    cancelledT: "أُلغيت الرحلة", cancelled: "{label} أُلغيت.",
    delayNewT: "الرحلة متأخرة", delayUpT: "تحديث التأخير", late: "{label} متأخرة الآن {time}.", lateDep: "{label} متأخرة الآن {time}، وتغادر {dep}.",
    onTimeT: "عادت لموعدها", onTime: "{label} عادت إلى الجدول.",
    gateNewT: "أُعلنت البوابة", gateChgT: "تغيّرت البوابة", gateNew: "{label}: توجّه إلى البوابة {gate}{term}.", gateChg: "{label}: تغيّرت البوابة من {from} إلى {gate}{term}.",
    boardingT: "بدأ الصعود", gateShort: "البوابة {gate}",
    testT: "تنبيه تجريبي من Flownto", test: "التنبيهات تعمل والتطبيق مغلق.",
  },
};

const LANGS = Object.keys(T);
const langOf = (l) => (LANGS.includes(l) ? l : "en");
// "2h 10m" comes out in the wrong order inside an Arabic sentence, and many readers do not know "h"
const value = (lang, v) => (lang === "ar" && typeof v === "string" ? v.replace(/(\d+) ?h\b/g, "$1 س").replace(/(\d+) ?m\b/g, "$1 د") : v);
const say = (lang, key, vars = {}) => T[langOf(lang)][key].replace(/\{(\w+)\}/g, (_, k) => (value(lang, vars[k]) ?? ""));

module.exports = { say, langOf, LANGS };
