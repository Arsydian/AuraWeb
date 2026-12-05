/**
 * Upload planning: grouping picked files into books and shows, guessing
 * author/series/title from folders and metadata.json, the folder each book
 * is filed under, and the shared upload rules.
 */
import { describe, expect, it } from "vitest";
import { isDiscFolder, parseTitleFolder, titleFolderName } from "../../shared/folder-names";
import { checkUploadPath, cleanSegment, partCount, partLength, skipReason } from "../../shared/upload-rules";
import {
  type PickedFile,
  type UploadGroup,
  applyMetadataJson,
  bookFolderOf,
  fromMetadataJson,
  groupProblem,
  guessBook,
  planUpload,
  targetFolder,
} from "../../web/lib/upload-plan";

/** A picked file with some bytes (size matters: empty files are skipped). */
const pick = (path: string, body = "x"): PickedFile => ({
  file: new File([body], path.slice(path.lastIndexOf("/") + 1)),
  path,
});

describe("shared rules", () => {
  it("knows which files to leave behind", () => {
    expect(skipReason("B0ABC123.license.json")).toBe("private");
    expect(skipReason("book.aaxc")).toBe("encrypted");
    expect(skipReason(".DS_Store")).toBe("clutter");
    expect(skipReason("Thumbs.db")).toBe("clutter");
    expect(skipReason("notes.pdf")).toBe("unsupported");
    expect(skipReason("book.M4B")).toBeNull();
    expect(skipReason("metadata.json")).toBeNull();
  });

  it("checks library paths", () => {
    expect(checkUploadPath("books", "Author/Title/book.m4b")).toBeNull();
    expect(checkUploadPath("books", "Author/Title/CD 1/01.mp3")).toBeNull();
    expect(checkUploadPath("books", "Title/book.m4b")).toMatch(/Author\/Title/);
    expect(checkUploadPath("books", "Author/Title/x.license.json")).toMatch(/private/);
    expect(checkUploadPath("books", "Author/ Title/book.m4b")).toMatch(/can't be empty/);
    expect(checkUploadPath("podcasts", "Show/ep.mp3")).toBeNull();
    expect(checkUploadPath("podcasts", "ep.mp3")).toMatch(/show folder/);
  });

  it("cleans names and splits files into equal parts", () => {
    expect(cleanSegment('  What: "A" Title?. ')).toBe("What A Title");
    const MiB = 1024 * 1024;
    expect(partCount(0)).toBe(1);
    expect(partCount(50 * MiB)).toBe(1);
    expect(partCount(50 * MiB + 1)).toBe(2);
    expect(partLength(120 * MiB, 1)).toBe(50 * MiB);
    expect(partLength(120 * MiB, 3)).toBe(20 * MiB);
  });

  it("reads and writes title folders", () => {
    expect(parseTitleFolder("[02] The Lantern Vault")).toEqual({ sequence: "2", title: "The Lantern Vault" });
    expect(titleFolderName("The Lantern Vault", "2")).toBe("[02] The Lantern Vault");
    expect(titleFolderName("Novella", "1.5")).toBe("[1.5] Novella");
    expect(titleFolderName("Alone", null)).toBe("Alone");
    expect(isDiscFolder("CD 2")).toBe(true);
    expect(isDiscFolder("Disc02")).toBe(true);
    expect(isDiscFolder("Extras")).toBe(false);
  });
});

describe("guessing from folders", () => {
  it.each([
    ["Project Hail Mary", { author: "", series: "", sequence: "", title: "Project Hail Mary" }],
    ["Andy Weir - Project Hail Mary", { author: "Andy Weir", title: "Project Hail Mary" }],
    ["Andy Weir/Project Hail Mary", { author: "Andy Weir", series: "", title: "Project Hail Mary" }],
    ["Ember Archive/[02] The Lantern Vault", { author: "", series: "Ember Archive", sequence: "2" }],
    ["Audiobooks/Andy Weir/Project Hail Mary", { author: "Andy Weir", series: "", title: "Project Hail Mary" }],
    [
      "Mira Okonkwo/Ember Archive/[02] The Lantern Vault",
      { author: "Mira Okonkwo", series: "Ember Archive", sequence: "2", title: "The Lantern Vault" },
    ],
    [
      "Audiobooks/Mira Okonkwo/Ember Archive/Book 2 - The Lantern Vault",
      { author: "Mira Okonkwo", series: "Ember Archive", sequence: "2", title: "The Lantern Vault" },
    ],
  ])("%s", (folder, expected) => {
    expect(guessBook(folder)).toMatchObject(expected);
  });

  it("prefers metadata.json", async () => {
    expect(fromMetadataJson({ title: "T", authors: ["A", "B"], series: ["Ember Archive #2.5"] })).toEqual({
      title: "T",
      author: "A; B",
      series: "Ember Archive",
      sequence: "2.5",
    });
    expect(fromMetadataJson({ series: ["Standalone Series"], authors: [] })).toEqual({
      series: "Standalone Series",
      sequence: "",
    });

    const { groups } = planUpload("books", [
      pick("Wrong Folder Name/book.m4b"),
      pick("Wrong Folder Name/metadata.json", JSON.stringify({ title: "Right", authors: ["Real Author"] })),
    ]);
    const group = await applyMetadataJson(groups[0]!);
    expect(group).toMatchObject({ author: "Real Author", title: "Right" });
  });
});

describe("grouping", () => {
  it("keeps disc folders inside their book and leaves out private and empty files", () => {
    expect(bookFolderOf("Author/Title/CD 1/01.mp3")).toBe("Author/Title");
    const { groups, ignored } = planUpload("books", [
      pick("Andy Weir/Project Hail Mary/CD 1/01.mp3"),
      pick("Andy Weir/Project Hail Mary/CD 2/01.mp3"),
      pick("Andy Weir/Project Hail Mary/cover.jpg"),
      pick("Andy Weir/Project Hail Mary/B0X.license.json"),
      pick("Andy Weir/Project Hail Mary/empty.txt", ""),
      pick("Andy Weir/The Martian/The Martian.m4b"),
      pick("Andy Weir/author.jpg"),
    ]);
    expect(ignored).toBe(1); // the author photo: no audio in that folder
    expect(groups.map((g) => g.title)).toEqual(["Project Hail Mary", "The Martian"]);
    const phm = groups[0]!;
    expect(phm.author).toBe("Andy Weir");
    expect(phm.files.map((f) => [f.relative, f.skip])).toEqual([
      ["B0X.license.json", "private"],
      ["CD 1/01.mp3", null],
      ["CD 2/01.mp3", null],
      ["cover.jpg", null],
      ["empty.txt", "empty"],
    ]);
  });

  it("groups podcasts by show", () => {
    const one = planUpload("podcasts", [pick("Signals/ep1.mp3"), pick("Signals/Bonus/ep2.mp3")]);
    expect(one.groups).toHaveLength(1);
    expect(one.groups[0]).toMatchObject({ title: "Signals" });
    expect(one.groups[0]!.files.map((f) => f.relative)).toEqual(["Bonus/ep2.mp3", "ep1.mp3"]);

    const many = planUpload("podcasts", [pick("Podcasts/Signals/ep1.mp3"), pick("Podcasts/Static/ep1.mp3")]);
    expect(many.groups.map((g) => g.title)).toEqual(["Signals", "Static"]);
  });
});

describe("target folders", () => {
  const group = (fields: Partial<UploadGroup>): UploadGroup => ({
    id: "x",
    source: "x",
    author: "Mira Okonkwo",
    series: "",
    sequence: "",
    title: "The Lantern Vault",
    files: [{ file: new File(["x"], "book.m4b"), relative: "book.m4b", skip: null }],
    ...fields,
  });

  it("builds the library layout the scanner reads", () => {
    expect(targetFolder("books", group({}))).toBe("Mira Okonkwo/The Lantern Vault/");
    expect(targetFolder("books", group({ series: "Ember Archive", sequence: "2" }))).toBe(
      "Mira Okonkwo/Ember Archive/[02] The Lantern Vault/",
    );
    // A number without a series isn't used (there's no series folder to sort).
    expect(targetFolder("books", group({ sequence: "2" }))).toBe("Mira Okonkwo/The Lantern Vault/");
    expect(targetFolder("books", group({ title: 'Vault: "Redux"?' }))).toBe("Mira Okonkwo/Vault Redux/");
    expect(targetFolder("podcasts", group({ title: "Signals" }))).toBe("Signals/");
  });

  it("explains what's missing", () => {
    expect(groupProblem("books", group({}))).toBeNull();
    expect(groupProblem("books", group({ author: " " }))).toMatch(/author/);
    expect(groupProblem("books", group({ title: "" }))).toMatch(/title/);
    expect(groupProblem("books", group({ series: "S", sequence: "two" }))).toMatch(/series number/);
    expect(groupProblem("podcasts", group({ title: "" }))).toMatch(/show/);
  });
});
