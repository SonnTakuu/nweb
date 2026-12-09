// b40 routes both the video header and the drafts sheet's New button through vuPick.
// Reopening an existing web draft still uses its original file-matching picker.
(() => {
    if (typeof window.vuPick !== "function" || typeof window.NWEB_NATIVE_CALL !== "function") return;
    const webPick = window.vuPick;
    let opening = false;
    window.vuPick = function () {
        if (!window.API?.live || window.VX?.want || location.protocol !== "https:") {
            return webPick.apply(this, arguments);
        }
        if (opening || !vxUpOn()) return;
        opening = true;
        const libraries = vxLibs().map(({id, name, type}) => ({id, name, type}));
        window.NWEB_NATIVE_CALL("video.publish.open", {libraries})
            .catch(error => toast(error.message))
            .finally(() => { opening = false; });
    };
})();
