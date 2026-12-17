
export const IS_BUILD: boolean = typeof __TARK_BUILD__ !== 'undefined';

export const BUILD_STAMP: string = typeof __TARK_BUILD__ === 'string' ? __TARK_BUILD__ : 'not a build (run from source)';
