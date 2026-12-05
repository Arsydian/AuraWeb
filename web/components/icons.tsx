/**
 * Icons: Material Symbols Rounded (the family Aura uses), as inline SVG.
 *
 * Each icon is imported as a raw SVG string at build time, so only the icons
 * listed here end up in the bundle (the full icon font would be 5 MB). The
 * path data is pulled out once and drawn with `fill: currentColor`, so icons
 * take the text color of their parent.
 */
import type { JSX } from "preact";
import add from "@material-symbols/svg-400/rounded/add.svg?raw";
import adminPanelSettings from "@material-symbols/svg-400/rounded/admin_panel_settings.svg?raw";
import analytics from "@material-symbols/svg-400/rounded/analytics.svg?raw";
import arrowBack from "@material-symbols/svg-400/rounded/arrow_back.svg?raw";
import arrowDropDown from "@material-symbols/svg-400/rounded/arrow_drop_down.svg?raw";
import barChart from "@material-symbols/svg-400/rounded/bar_chart.svg?raw";
import bedtime from "@material-symbols/svg-400/rounded/bedtime.svg?raw";
import block from "@material-symbols/svg-400/rounded/block.svg?raw";
import bolt from "@material-symbols/svg-400/rounded/bolt.svg?raw";
import cancel from "@material-symbols/svg-400/rounded/cancel.svg?raw";
import check from "@material-symbols/svg-400/rounded/check.svg?raw";
import checkCircle from "@material-symbols/svg-400/rounded/check_circle-fill.svg?raw";
import chevronRight from "@material-symbols/svg-400/rounded/chevron_right.svg?raw";
import close from "@material-symbols/svg-400/rounded/close.svg?raw";
import cloudUpload from "@material-symbols/svg-400/rounded/cloud_upload.svg?raw";
import collectionsBookmark from "@material-symbols/svg-400/rounded/collections_bookmark.svg?raw";
import contentCopy from "@material-symbols/svg-400/rounded/content_copy.svg?raw";
import deleteIcon from "@material-symbols/svg-400/rounded/delete.svg?raw";
import doneAll from "@material-symbols/svg-400/rounded/done_all.svg?raw";
import download from "@material-symbols/svg-400/rounded/download.svg?raw";
import driveFolderUpload from "@material-symbols/svg-400/rounded/drive_folder_upload.svg?raw";
import edit from "@material-symbols/svg-400/rounded/edit.svg?raw";
import error from "@material-symbols/svg-400/rounded/error.svg?raw";
import folder from "@material-symbols/svg-400/rounded/folder.svg?raw";
import folderOff from "@material-symbols/svg-400/rounded/folder_off.svg?raw";
import formatListBulleted from "@material-symbols/svg-400/rounded/format_list_bulleted.svg?raw";
import forward30 from "@material-symbols/svg-400/rounded/forward_30.svg?raw";
import gridViewFill from "@material-symbols/svg-400/rounded/grid_view-fill.svg?raw";
import gridView from "@material-symbols/svg-400/rounded/grid_view.svg?raw";
import group from "@material-symbols/svg-400/rounded/group.svg?raw";
import headphones from "@material-symbols/svg-400/rounded/headphones.svg?raw";
import history from "@material-symbols/svg-400/rounded/history.svg?raw";
import hourglass from "@material-symbols/svg-400/rounded/hourglass_empty.svg?raw";
import image from "@material-symbols/svg-400/rounded/image.svg?raw";
import info from "@material-symbols/svg-400/rounded/info.svg?raw";
import keyboardArrowDown from "@material-symbols/svg-400/rounded/keyboard_arrow_down.svg?raw";
import libraryMusic from "@material-symbols/svg-400/rounded/library_music.svg?raw";
import fire from "@material-symbols/svg-400/rounded/local_fire_department.svg?raw";
import lock from "@material-symbols/svg-400/rounded/lock.svg?raw";
import lockOpen from "@material-symbols/svg-400/rounded/lock_open.svg?raw";
import logout from "@material-symbols/svg-400/rounded/logout.svg?raw";
import mail from "@material-symbols/svg-400/rounded/mail.svg?raw";
import manageSearch from "@material-symbols/svg-400/rounded/manage_search.svg?raw";
import menuBook from "@material-symbols/svg-400/rounded/menu_book-fill.svg?raw";
import mic from "@material-symbols/svg-400/rounded/mic.svg?raw";
import mobile from "@material-symbols/svg-400/rounded/mobile.svg?raw";
import moreVert from "@material-symbols/svg-400/rounded/more_vert.svg?raw";
import openInNew from "@material-symbols/svg-400/rounded/open_in_new.svg?raw";
import pause from "@material-symbols/svg-400/rounded/pause-fill.svg?raw";
import person from "@material-symbols/svg-400/rounded/person.svg?raw";
import personAdd from "@material-symbols/svg-400/rounded/person_add.svg?raw";
import play from "@material-symbols/svg-400/rounded/play_arrow-fill.svg?raw";
import podcasts from "@material-symbols/svg-400/rounded/podcasts.svg?raw";
import progressActivity from "@material-symbols/svg-400/rounded/progress_activity.svg?raw";
import qrCode from "@material-symbols/svg-400/rounded/qr_code_2.svg?raw";
import refresh from "@material-symbols/svg-400/rounded/refresh.svg?raw";
import remove from "@material-symbols/svg-400/rounded/remove.svg?raw";
import replay10 from "@material-symbols/svg-400/rounded/replay_10.svg?raw";
import schedule from "@material-symbols/svg-400/rounded/schedule.svg?raw";
import search from "@material-symbols/svg-400/rounded/search.svg?raw";
import settingsFill from "@material-symbols/svg-400/rounded/settings-fill.svg?raw";
import settings from "@material-symbols/svg-400/rounded/settings.svg?raw";
import skipNext from "@material-symbols/svg-400/rounded/skip_next-fill.svg?raw";
import skipPrevious from "@material-symbols/svg-400/rounded/skip_previous-fill.svg?raw";
import speed from "@material-symbols/svg-400/rounded/speed.svg?raw";
import sync from "@material-symbols/svg-400/rounded/sync.svg?raw";
import timer from "@material-symbols/svg-400/rounded/timer.svg?raw";
import travelExplore from "@material-symbols/svg-400/rounded/travel_explore.svg?raw";
import undo from "@material-symbols/svg-400/rounded/undo.svg?raw";
import upload from "@material-symbols/svg-400/rounded/upload.svg?raw";
import uploadFile from "@material-symbols/svg-400/rounded/upload_file.svg?raw";
import warning from "@material-symbols/svg-400/rounded/warning.svg?raw";

/** Raw SVG source for every icon the app uses, by name. */
const SOURCES = {
  add,
  adminPanelSettings,
  analytics,
  arrowBack,
  arrowDropDown,
  barChart,
  bedtime,
  block,
  bolt,
  cancel,
  check,
  checkCircle,
  chevronRight,
  close,
  cloudUpload,
  collectionsBookmark,
  contentCopy,
  delete: deleteIcon,
  doneAll,
  download,
  driveFolderUpload,
  edit,
  error,
  fire,
  folder,
  folderOff,
  formatListBulleted,
  forward30,
  gridView,
  gridViewFill,
  group,
  headphones,
  history,
  hourglass,
  image,
  info,
  keyboardArrowDown,
  libraryMusic,
  lock,
  lockOpen,
  logout,
  mail,
  manageSearch,
  menuBook,
  mic,
  mobile,
  moreVert,
  openInNew,
  pause,
  person,
  personAdd,
  play,
  podcasts,
  progressActivity,
  qrCode,
  refresh,
  remove,
  replay10,
  schedule,
  search,
  settings,
  settingsFill,
  skipNext,
  skipPrevious,
  speed,
  sync,
  timer,
  travelExplore,
  undo,
  upload,
  uploadFile,
  warning,
};

export type IconName = keyof typeof SOURCES;

/** Parsed once on first use: the viewBox and path data of each icon. */
const parsed = new Map<IconName, { viewBox: string; paths: string[] }>();

/** Pull the viewBox and every path's `d` out of a Material Symbols SVG file. */
export function parseSvg(source: string): { viewBox: string; paths: string[] } {
  const viewBox = /viewBox="([^"]+)"/.exec(source)?.[1] ?? "0 -960 960 960";
  const paths = [...source.matchAll(/\sd="([^"]+)"/g)].map((m) => m[1]!);
  return { viewBox, paths };
}

interface IconProps extends Omit<JSX.SVGAttributes<SVGSVGElement>, "icon"> {
  name: IconName;
  /** Pixel size (width and height). Default 24. */
  size?: number;
  /** Accessible label. Without one, the icon is hidden from screen readers. */
  label?: string;
}

/** A Material Symbols Rounded icon in the current text color. */
export function Icon({ name, size = 24, label, class: className, ...rest }: IconProps) {
  let icon = parsed.get(name);
  if (!icon) {
    icon = parseSvg(SOURCES[name]);
    parsed.set(name, icon);
  }
  return (
    <svg
      viewBox={icon.viewBox}
      width={size}
      height={size}
      fill="currentColor"
      class={`shrink-0 ${className ?? ""}`}
      role={label ? "img" : undefined}
      aria-label={label}
      aria-hidden={label ? undefined : true}
      focusable="false"
      {...rest}
    >
      {icon.paths.map((d) => (
        <path key={d} d={d} />
      ))}
    </svg>
  );
}
