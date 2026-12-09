/*@@seg:sharing*/
// Family settings belong to a pair of accounts. The demo keeps the same pair when switching accounts.
var familySharing = {userId: null, items: null, busy: null, error: null};
var demoFamilyLevels = (function () {
  try { return JSON.parse(localStorage.getItem("nweb-demo-family-levels")) || {}; }
  catch (_) { return {}; }
})();

function familyPairKey(a, b) {
  return [String(a), String(b)].sort().join("/");
}

function familyDemoItems(actor) {
  return USERS.filter(function (user) {
    return user.id !== actor && !user.off;
  }).map(function (user) {
    return {userId: user.id, displayName: user.dn,
      level: demoFamilyLevels[familyPairKey(actor, user.id)] || "posts"};
  });
}

function familySharingLoad() {
  var actor = meU().id;
  var state = familySharing;
  var request = API.live ? areq("GET", "/api/settings/family-sharing")
    : Promise.resolve({items: familyDemoItems(actor)});
  return request.then(function (result) {
    if (familySharing !== state) return false;
    state.items = result.items;
    state.error = null;
    return true;
  }, function (error) {
    if (familySharing !== state) return false;
    state.items = null;
    state.error = error;
    return true;
  });
}

function familySharingDraw() {
  if ($("sx")) { sxmk(); sxdraw(0); }
}

function familySharingSave(member, level) {
  var state = familySharing;
  if (state.busy !== null || member.level === level) return;
  state.busy = member.userId;
  var request;
  if (API.live) {
    request = areq("PUT", "/api/settings/family-sharing/" + encodeURIComponent(member.userId), {level: level});
  } else {
    demoFamilyLevels[familyPairKey(state.userId, member.userId)] = level;
    try { localStorage.setItem("nweb-demo-family-levels", JSON.stringify(demoFamilyLevels)); } catch (_) {}
    request = Promise.resolve();
  }
  request.then(function () {
    if (familySharing !== state) return;
    member.level = level;
    lmreset();
    phsReset();
    memClear();
    phxEmit("change", phxCtx());
    mchg();
  }, function (error) {
    if (familySharing === state) toast(errText(error));
  }).finally(function () {
    if (familySharing !== state) return;
    state.busy = null;
    familySharingDraw();
  });
}

function familySharingSettings(pages) {
  var actor = meU();
  if (!actor) { familySharing = {userId:null}; return; }
  if (familySharing.userId !== actor.id) {
    familySharing = {userId: actor.id, items: null, busy: null, error: null};
  }
  var state = familySharing;
  var title = t("familyShare.title");
  pages.acct.g.splice(1, 0, {r:[{k:"go", t:title, to:"family-sharing"}]});
  var groups = [];
  if (state.error) {
    groups.push({r:[{k:"btn", t:t("common.retry"), act:function () {
      familySharingLoad().then(familySharingDraw);
    }}], n:errText(state.error)});
  } else if (!state.items || !state.items.length) {
    groups.push({r:[], n:state.items ? t("familyShare.empty") : t("common.loading")});
  } else {
    state.items.forEach(function (member) {
      groups.push({t:imesc(member.displayName), r:["posts", "library"].map(function (level) {
        return {k:"radio", t:t("familyShare." + level),
          get:function () { return member.level === level; },
          dis:function () { return state.busy !== null; },
          set:function () { familySharingSave(member, level); }};
      })});
    });
    groups[0].pre = t("familyShare.note");
  }
  pages["family-sharing"] = {t:title, up:"acct", load:familySharingLoad, g:groups};
}
