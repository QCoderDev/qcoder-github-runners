#!/usr/bin/env node
import {
	Architecture,
	CompositeProvider,
	Ec2RunnerProvider,
	GitHubRunners,
	Os,
	RunnerImageComponent,
} from "@cloudsnorkel/cdk-github-runners";
import { App, aws_ec2 as ec2, Size, Stack } from "aws-cdk-lib";

// ---- Edit here: explicit InstanceType objects ----
const instanceTypes: ec2.InstanceType[] = [
	ec2.InstanceType.of(ec2.InstanceClass.C8G, ec2.InstanceSize.LARGE),
	ec2.InstanceType.of(ec2.InstanceClass.C8G, ec2.InstanceSize.XLARGE),
	ec2.InstanceType.of(ec2.InstanceClass.M8G, ec2.InstanceSize.MEDIUM),
	ec2.InstanceType.of(ec2.InstanceClass.M8G, ec2.InstanceSize.LARGE),
	ec2.InstanceType.of(ec2.InstanceClass.M8G, ec2.InstanceSize.XLARGE),
	ec2.InstanceType.of(ec2.InstanceClass.C5, ec2.InstanceSize.XLARGE),
	ec2.InstanceType.of(ec2.InstanceClass.M7I, ec2.InstanceSize.LARGE),
	ec2.InstanceType.of(ec2.InstanceClass.C7I, ec2.InstanceSize.LARGE),
];

const app = new App();
const stack = new Stack(app, "github-runners", {
	env: { region: "ap-southeast-3" },
});

const vpc = new ec2.Vpc(stack, "VPC", {
	subnetConfiguration: [{ name: "Public", subnetType: ec2.SubnetType.PUBLIC }],
	natGateways: 0,
});

const IMAGE_OS = Os.LINUX_UBUNTU_2404;
const IMAGE_CMDS = [
	"systemctl mask apt-daily.timer apt-daily-upgrade.timer",
	"apt purge -y unattended-upgrades",
	"apt update",
	"apt install -y build-essential libatomic1 pkg-config zstd",
	"apt upgrade -y",
	"apt autoremove -y",
	"apt clean -y",
	"apt autoclean -y",
];

// ARM/x86 detection from the instance-type string ("c8g.medium", "m5.large", etc.)
const isArmFamily = (s: string) => /\dg\./.test(s) || /^a1\./.test(s);
const archOf = (itype: ec2.InstanceType) =>
	isArmFamily(itype.toString()) ? Architecture.ARM64 : Architecture.X86_64;

const armImageBuilder = Ec2RunnerProvider.imageBuilder(
	stack,
	"ArmImageBuilder",
	{
		architecture: Architecture.ARM64,
		os: IMAGE_OS,
		awsImageBuilderOptions: {
			instanceType: ec2.InstanceType.of(
				ec2.InstanceClass.M8G,
				ec2.InstanceSize.MEDIUM,
			),
		},
		vpc,
	},
);
armImageBuilder.addComponent(
	RunnerImageComponent.custom({
		commands: [
			...IMAGE_CMDS,
			'cd "$(mktemp -d)"',
			"curl --retry 3 -fsSLo playwright.tgz https://registry.npmjs.org/playwright-core/-/playwright-core-1.66.0.tgz",
			"echo '48c71e982a7bfa578df2dd534f26aab915d19e85ea7aa931ea550da25ef30890  playwright.tgz' | sha256sum -c -",
			"tar -xzf playwright.tgz",
			"/home/runner/externals/node24/bin/node package/cli.js install-deps",
			"rm -rf package playwright.tgz",
		],
	}),
);

const x86ImageBuilder = Ec2RunnerProvider.imageBuilder(
	stack,
	"X86ImageBuilder",
	{
		architecture: Architecture.X86_64,
		os: IMAGE_OS,
		awsImageBuilderOptions: {
			instanceType: ec2.InstanceType.of(
				ec2.InstanceClass.M5,
				ec2.InstanceSize.LARGE,
			),
		},
		vpc,
	},
);
x86ImageBuilder.addComponent(
	RunnerImageComponent.custom({ commands: IMAGE_CMDS }),
);

const makeProvider = (id: string, itype: ec2.InstanceType, spot: boolean) =>
	new Ec2RunnerProvider(stack, id, {
		instanceType: itype,
		storageSize: Size.gibibytes(50),
		labels: ["ec2", itype.toString()],
		imageBuilder:
			archOf(itype) === Architecture.ARM64 ? armImageBuilder : x86ImageBuilder,
		spot,
		vpc,
		// Spot in ap-southeast-3b only: most reclaims hit ap-southeast-3a
		subnetSelection: spot ? { subnets: [vpc.publicSubnets[1]] } : undefined,
	});

// Try spot first and fall back to on-demand when there is no spot capacity, instead of leaving the job queued
const providers = instanceTypes.map((itype) => {
	const id = `runner-${itype.toString().replace(/\./g, "-")}`;
	return CompositeProvider.fallback(stack, `${id}-fallback`, [
		makeProvider(id, itype, true),
		makeProvider(`${id}-on-demand`, itype, false),
	]);
});

const runners = new GitHubRunners(stack, "runners", { providers });

// Optional, keep if useful
runners.createLogsInsightsQueries();
runners.metricJobCompleted();
runners.failedImageBuildsTopic();

app.synth();
