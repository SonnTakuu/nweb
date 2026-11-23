export function parsePhotoEdit(env){const v=env.NWEB_PHOTO_EDIT??'off';if(!['on','off'].includes(v))throw new Error('环境变量 NWEB_PHOTO_EDIT 只能是 on 或 off');return v==='on';}
