import React from 'react';
import { ActionSheetIOS, Alert, Text } from 'react-native';
import { act, fireEvent, screen, waitFor } from '@testing-library/react-native';
import { readFileSync, existsSync, readdirSync, statSync } from 'fs';
import { join, basename, relative } from 'path';
import * as ImagePicker from 'expo-image-picker';
import { renderWithProviders } from '../../src/testing/renderWithProviders';
import { ocrDraftFixture } from '../../src/testing/fixtures';
import { ApiError } from '../../src/api/types';

jest.mock('expo-router', () => {
  const router = { push: jest.fn(), replace: jest.fn(), back: jest.fn(), navigate: jest.fn(), canGoBack: jest.fn(() => true) };
  const Passthrough = ({ children }: any) => children ?? null;
  const Stack: any = Passthrough;
  Stack.Screen = () => null;
  return {
    router,
    useRouter: () => router,
    useLocalSearchParams: jest.fn(() => ({})),
    useGlobalSearchParams: jest.fn(() => ({})),
    useSegments: jest.fn(() => []),
    usePathname: jest.fn(() => '/ocr'),
    useFocusEffect: jest.fn(),
    useNavigation: jest.fn(() => ({ setOptions: jest.fn(), goBack: jest.fn(), addListener: jest.fn(() => jest.fn()) })),
    Stack,
    Slot: Passthrough,
    Redirect: () => null,
    Link: Passthrough,
  };
});

const { router } = jest.requireMock('expo-router');
const srcDir = join(__dirname, '..', '..', 'src');

function walk(dir: string): string[] {
  if (!existsSync(dir)) return [];
  return readdirSync(dir).flatMap((name) => {
    const p = join(dir, name);
    return statSync(p).isDirectory() ? walk(p) : [p];
  });
}

function findExport(name: string): any {
  const re = new RegExp(
    `export\\s+(default\\s+)?(async\\s+)?(const|let|function|class)\\s+${name}\\b|export\\s*\\{[^}]*\\b${name}\\b[^}]*\\}`,
  );
  const appDir = join(srcDir, 'app');
  const files = walk(srcDir)
    .filter((f) => /\.(tsx?|jsx?)$/.test(f) && !/\.test\./.test(f) && relative(appDir, f).startsWith('..'))
    .filter((f) => re.test(readFileSync(f, 'utf8')))
    .sort((a, b) => Number(!basename(a).startsWith(name)) - Number(!basename(b).startsWith(name)));
  for (const f of files) {
    const mod = require(f);
    const value = mod[name] ?? (basename(f).startsWith(name) ? mod.default : undefined);
    if (value) return value;
  }
  throw new Error(`${name} is not exported from any module in src/`);
}

function findRoute(route: string): any {
  const appDir = join(srcDir, 'app');
  const file = walk(appDir).find((f) => {
    const rel = relative(appDir, f).split('\\').join('/');
    if (!/\.(tsx|ts|jsx|js)$/.test(rel)) return false;
    const segs = rel.replace(/\.(tsx|ts|jsx|js)$/, '').split('/').filter((s) => !/^\(.*\)$/.test(s));
    if (segs[segs.length - 1] === 'index') segs.pop();
    return '/' + segs.join('/') === route;
  });
  if (!file) throw new Error(`route ${route} not found in src/app`);
  return require(file).default;
}

const flush = () =>
  act(async () => {
    await new Promise((r) => setTimeout(r, 0));
  });

const ASSET_URI = 'file:///var/mobile/Containers/Data/tmp/ocr-receipt-42.jpg';
const ASSET = { uri: ASSET_URI, width: 1200, height: 1800, fileName: 'ocr-receipt-42.jpg', mimeType: 'image/jpeg', type: 'image' };
const GALLERY = /library|gallery|photos|choose/i;
const CAMERA = /camera|take/i;
const PICK_TEXT = /photo|receipt|gallery|library|camera|image|picture|scan|take|choose|select/i;
const NON_PICK = /^(confirm draft|fill manually|cancel|retry|back to product list)$/i;

const picker = ImagePicker as unknown as {
  launchImageLibraryAsync: jest.Mock;
  launchCameraAsync: jest.Mock;
};

let preferred: RegExp = GALLERY;

function pickerCalls(): any[][] {
  return [...picker.launchImageLibraryAsync.mock.calls, ...picker.launchCameraAsync.mock.calls];
}

function textOf(el: any): string {
  return String([].concat(el.props.children ?? []).join(''));
}

async function pickImage(option: RegExp = GALLERY) {
  preferred = option;
  await flush();
  const target = option === CAMERA ? picker.launchCameraAsync : picker.launchImageLibraryAsync;
  if (target.mock.calls.length === 0) {
    const all = screen.queryAllByText(PICK_TEXT).filter((el) => !NON_PICK.test(textOf(el).trim()));
    const candidates = [...all.filter((el) => option.test(textOf(el))), ...all.filter((el) => !option.test(textOf(el)))];
    for (const el of candidates) {
      fireEvent.press(el);
      await flush();
      if (target.mock.calls.length > 0) break;
    }
  }
  await waitFor(() => expect(target.mock.calls.length).toBeGreaterThan(0));
  await flush();
}

function shows(value: string): boolean {
  return (
    screen.queryAllByText(value, { exact: false }).length > 0 || screen.queryAllByDisplayValue(value).length > 0
  );
}

function DraftProbe() {
  const useOcrDraft = findExport('useOcrDraft');
  const { draft } = useOcrDraft();
  return <Text testID="probe-draft">{draft ? `context draft ${draft.draft_id}` : 'context no draft'}</Text>;
}

const DRAFT = () =>
  ocrDraftFixture({
    draft_id: 31,
    raw_image_url: 'http://localhost:54321/storage/v1/object/sign/receipts/u1/ocr-31.jpg?token=abc',
    extracted_data: { brand: 'Bosch', model: 'GSR 12V-15', purchase_date: '2026-05-04', store_name: 'MediaMarkt Warszawa' },
  });

beforeEach(() => {
  jest.restoreAllMocks();
  jest.clearAllMocks();
  preferred = GALLERY;
  picker.launchImageLibraryAsync.mockImplementation(async () => ({ canceled: false, assets: [ASSET] }));
  picker.launchCameraAsync.mockImplementation(async () => ({ canceled: false, assets: [ASSET] }));
  jest.spyOn(Alert, 'alert').mockImplementation((_title: any, _msg?: any, buttons?: any[]) => {
    const list = buttons ?? [];
    const b = list.find((x) => preferred.test(x?.text ?? '')) ?? list.find((x) => x?.style !== 'cancel');
    b?.onPress?.();
  });
  if (ActionSheetIOS && typeof ActionSheetIOS.showActionSheetWithOptions === 'function') {
    jest.spyOn(ActionSheetIOS, 'showActionSheetWithOptions').mockImplementation((opts: any, cb: any) => {
      const i = (opts.options as any[]).findIndex((o) => preferred.test(String(o)));
      cb(i >= 0 ? i : 0);
    });
  }
});

describe('OcrScannerScreen: scanning', () => {
  it('picks from the gallery (images), sends the picked file to createOcrDraft and shows the extracted data with Confirm draft', async () => {
    const OcrScannerScreen = findExport('OcrScannerScreen');
    const createOcrDraft = jest.fn(async (_image: any) => DRAFT());
    renderWithProviders(<OcrScannerScreen />, { api: { createOcrDraft } });
    await pickImage(GALLERY);
    expect(picker.launchImageLibraryAsync).toHaveBeenCalled();
    const opts = picker.launchImageLibraryAsync.mock.calls[0][0];
    expect(opts.mediaTypes).toEqual(expect.arrayContaining(['images']));
    await waitFor(() => expect(createOcrDraft).toHaveBeenCalledTimes(1));
    const file = createOcrDraft.mock.calls[0][0];
    expect(file).toMatchObject({ uri: ASSET_URI });
    expect(typeof file.name).toBe('string');
    expect(file.name.length).toBeGreaterThan(0);
    expect(typeof file.type).toBe('string');
    await screen.findByText('Confirm draft');
    for (const v of ['Bosch', 'GSR 12V-15', '2026-05-04', 'MediaMarkt Warszawa']) {
      expect(shows(v)).toBe(true);
    }
    expect(screen.queryByText('Back to Product list')).toBeNull();
    expect(router.back).not.toHaveBeenCalled();
  });

  it('takes a photo with the camera and sends it to createOcrDraft', async () => {
    const OcrScannerScreen = findExport('OcrScannerScreen');
    const createOcrDraft = jest.fn(async (_image: any) => DRAFT());
    renderWithProviders(<OcrScannerScreen />, { api: { createOcrDraft } });
    await pickImage(CAMERA);
    expect(picker.launchCameraAsync).toHaveBeenCalled();
    await waitFor(() => expect(createOcrDraft).toHaveBeenCalledTimes(1));
    expect(createOcrDraft.mock.calls[0][0]).toMatchObject({ uri: ASSET_URI });
    await screen.findByText('Confirm draft');
  });

  it('shows only the fields that were extracted (partial draft)', async () => {
    const OcrScannerScreen = findExport('OcrScannerScreen');
    const createOcrDraft = jest.fn(async (_image: any) =>
      ocrDraftFixture({ draft_id: 32, extracted_data: { brand: 'Philips' } }),
    );
    renderWithProviders(<OcrScannerScreen />, { api: { createOcrDraft } });
    await pickImage(GALLERY);
    await screen.findByText('Confirm draft');
    expect(shows('Philips')).toBe(true);
  });

  it('a cancelled picker does not call createOcrDraft', async () => {
    picker.launchImageLibraryAsync.mockImplementation(async () => ({ canceled: true, assets: null }));
    picker.launchCameraAsync.mockImplementation(async () => ({ canceled: true, assets: null }));
    const OcrScannerScreen = findExport('OcrScannerScreen');
    const createOcrDraft = jest.fn(async (_image: any) => DRAFT());
    renderWithProviders(<OcrScannerScreen />, { api: { createOcrDraft } });
    await pickImage(GALLERY);
    await flush();
    expect(createOcrDraft).not.toHaveBeenCalled();
    expect(screen.queryByText('Confirm draft')).toBeNull();
  });
});

describe('OcrScannerScreen: draft actions', () => {
  it('Confirm draft stores the draft in the OCR draft context and goes back without discarding', async () => {
    const OcrScannerScreen = findExport('OcrScannerScreen');
    const createOcrDraft = jest.fn(async (_image: any) => DRAFT());
    const discardOcrDraft = jest.fn(async (_id: number) => {});
    renderWithProviders(
      <>
        <OcrScannerScreen />
        <DraftProbe />
      </>,
      { api: { createOcrDraft, discardOcrDraft } },
    );
    expect(screen.getByText('context no draft')).toBeTruthy();
    await pickImage(GALLERY);
    fireEvent.press(await screen.findByText('Confirm draft'));
    await waitFor(() => expect(router.back).toHaveBeenCalledTimes(1));
    expect(screen.getByText('context draft 31')).toBeTruthy();
    expect(discardOcrDraft).not.toHaveBeenCalled();
    expect(router.replace).not.toHaveBeenCalled();
  });

  it('Fill manually with a pending draft discards it, clears the context and goes back', async () => {
    const OcrScannerScreen = findExport('OcrScannerScreen');
    const createOcrDraft = jest.fn(async (_image: any) => DRAFT());
    const discardOcrDraft = jest.fn(async (_id: number) => {});
    renderWithProviders(
      <>
        <OcrScannerScreen />
        <DraftProbe />
      </>,
      { api: { createOcrDraft, discardOcrDraft }, draft: ocrDraftFixture({ draft_id: 5 }) },
    );
    await pickImage(GALLERY);
    await screen.findByText('Confirm draft');
    fireEvent.press(screen.getByText('Fill manually'));
    await waitFor(() => expect(router.back).toHaveBeenCalledTimes(1));
    expect(discardOcrDraft).toHaveBeenCalledWith(31);
    expect(screen.getByText('context no draft')).toBeTruthy();
  });

  it('Cancel with a pending draft discards it, clears the context and goes back', async () => {
    const OcrScannerScreen = findExport('OcrScannerScreen');
    const createOcrDraft = jest.fn(async (_image: any) => DRAFT());
    const discardOcrDraft = jest.fn(async (_id: number) => {});
    renderWithProviders(
      <>
        <OcrScannerScreen />
        <DraftProbe />
      </>,
      { api: { createOcrDraft, discardOcrDraft }, draft: ocrDraftFixture({ draft_id: 5 }) },
    );
    await pickImage(GALLERY);
    await screen.findByText('Confirm draft');
    fireEvent.press(screen.getByText('Cancel'));
    await waitFor(() => expect(router.back).toHaveBeenCalledTimes(1));
    expect(discardOcrDraft).toHaveBeenCalledWith(31);
    expect(screen.getByText('context no draft')).toBeTruthy();
  });

  it('Cancel before any scan goes back without discarding anything', async () => {
    picker.launchImageLibraryAsync.mockImplementation(async () => ({ canceled: true, assets: null }));
    picker.launchCameraAsync.mockImplementation(async () => ({ canceled: true, assets: null }));
    const OcrScannerScreen = findExport('OcrScannerScreen');
    const createOcrDraft = jest.fn(async (_image: any) => DRAFT());
    const discardOcrDraft = jest.fn(async (_id: number) => {});
    renderWithProviders(<OcrScannerScreen />, { api: { createOcrDraft, discardOcrDraft } });
    await flush();
    fireEvent.press(screen.getByText('Cancel'));
    await waitFor(() => expect(router.back).toHaveBeenCalledTimes(1));
    expect(discardOcrDraft).not.toHaveBeenCalled();
  });
});

describe('OcrScannerScreen: errors', () => {
  for (const code of ['IMAGE_INVALID', 'OCR_FAILED', 'OCR_UNREADABLE']) {
    it(`${code} is shown inline with Fill manually (no General Error Screen); Fill manually goes back without discarding`, async () => {
      const OcrScannerScreen = findExport('OcrScannerScreen');
      const createOcrDraft = jest.fn(async (_image: any): Promise<any> => {
        throw new ApiError(code, `server says ${code}`);
      });
      const discardOcrDraft = jest.fn(async (_id: number) => {});
      renderWithProviders(<OcrScannerScreen />, { api: { createOcrDraft, discardOcrDraft } });
      await pickImage(GALLERY);
      await waitFor(() => expect(createOcrDraft).toHaveBeenCalledTimes(1));
      await screen.findByText('Fill manually');
      expect(screen.queryByText('Back to Product list')).toBeNull();
      expect(router.replace).not.toHaveBeenCalled();
      fireEvent.press(screen.getByText('Fill manually'));
      await waitFor(() => expect(router.back).toHaveBeenCalledTimes(1));
      expect(discardOcrDraft).not.toHaveBeenCalled();
    });
  }

  it('after an inline OCR_UNREADABLE the user can scan again and get a draft', async () => {
    const OcrScannerScreen = findExport('OcrScannerScreen');
    const createOcrDraft = jest
      .fn(async (_image: any): Promise<any> => DRAFT())
      .mockImplementationOnce(async () => {
        throw new ApiError('OCR_UNREADABLE', 'unreadable');
      });
    renderWithProviders(<OcrScannerScreen />, { api: { createOcrDraft } });
    await pickImage(GALLERY);
    await waitFor(() => expect(createOcrDraft).toHaveBeenCalledTimes(1));
    await screen.findByText('Fill manually');
    picker.launchImageLibraryAsync.mockClear();
    picker.launchCameraAsync.mockClear();
    await pickImage(GALLERY);
    await waitFor(() => expect(createOcrDraft).toHaveBeenCalledTimes(2));
    await screen.findByText('Confirm draft');
    expect(shows('Bosch')).toBe(true);
  });

  it('UPLOAD_FAILED opens the General Error Screen with Retry, Back to Product list and Fill manually', async () => {
    const OcrScannerScreen = findExport('OcrScannerScreen');
    const createOcrDraft = jest.fn(async (_image: any): Promise<any> => {
      throw new ApiError('UPLOAD_FAILED', 'upload failed');
    });
    const discardOcrDraft = jest.fn(async (_id: number) => {});
    renderWithProviders(<OcrScannerScreen />, { api: { createOcrDraft, discardOcrDraft } });
    await pickImage(GALLERY);
    await screen.findByText('Back to Product list');
    expect(screen.getByText('Retry')).toBeTruthy();
    expect(screen.getByText('Fill manually')).toBeTruthy();
    fireEvent.press(screen.getByText('Fill manually'));
    await waitFor(() => expect(router.back).toHaveBeenCalledTimes(1));
    expect(discardOcrDraft).not.toHaveBeenCalled();
  });

  it('Retry on UPLOAD_FAILED repeats createOcrDraft with the same image and shows the draft', async () => {
    const OcrScannerScreen = findExport('OcrScannerScreen');
    const createOcrDraft = jest
      .fn(async (_image: any): Promise<any> => DRAFT())
      .mockImplementationOnce(async () => {
        throw new ApiError('UPLOAD_FAILED', 'upload failed');
      });
    renderWithProviders(<OcrScannerScreen />, { api: { createOcrDraft } });
    await pickImage(GALLERY);
    await screen.findByText('Back to Product list');
    const pickedBefore = pickerCalls().length;
    fireEvent.press(screen.getByText('Retry'));
    await waitFor(() => expect(createOcrDraft).toHaveBeenCalledTimes(2));
    expect(createOcrDraft.mock.calls[1][0]).toMatchObject({ uri: ASSET_URI });
    expect(pickerCalls().length).toBe(pickedBefore);
    await screen.findByText('Confirm draft');
    expect(shows('GSR 12V-15')).toBe(true);
  });

  it('Back to Product list on UPLOAD_FAILED replaces the route with /', async () => {
    const OcrScannerScreen = findExport('OcrScannerScreen');
    const createOcrDraft = jest.fn(async (_image: any): Promise<any> => {
      throw new ApiError('UPLOAD_FAILED', 'upload failed');
    });
    renderWithProviders(<OcrScannerScreen />, { api: { createOcrDraft } });
    await pickImage(GALLERY);
    fireEvent.press(await screen.findByText('Back to Product list'));
    await waitFor(() => expect(router.replace).toHaveBeenCalledWith('/'));
  });

  it('a general error (NETWORK_ERROR) opens the General Error Screen', async () => {
    const OcrScannerScreen = findExport('OcrScannerScreen');
    const createOcrDraft = jest.fn(async (_image: any): Promise<any> => {
      throw new ApiError('NETWORK_ERROR', 'network');
    });
    renderWithProviders(<OcrScannerScreen />, { api: { createOcrDraft } });
    await pickImage(GALLERY);
    await screen.findByText('Back to Product list');
    expect(screen.getByText('Retry')).toBeTruthy();
  });
});

describe('/ocr route', () => {
  it('renders the OCR Scanner (not a placeholder): scanning calls createOcrDraft and shows Confirm draft', async () => {
    const Route = findRoute('/ocr');
    const createOcrDraft = jest.fn(async (_image: any) => DRAFT());
    renderWithProviders(<Route />, { api: { createOcrDraft } });
    await flush();
    expect(screen.getByText('Cancel')).toBeTruthy();
    await pickImage(GALLERY);
    await waitFor(() => expect(createOcrDraft).toHaveBeenCalledTimes(1));
    await screen.findByText('Confirm draft');
  });
});
